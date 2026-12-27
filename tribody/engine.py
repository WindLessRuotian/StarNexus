"""对话引擎：一个对话有多轮，每一轮是直答、讨论、审查或协作开发。"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import random
import re
import shutil
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from . import gitops, intent, models, preview, prompts
from .bodies import IMAGES, LABELS, Body, Result, make
from .browser import Browser
from .config import FROZEN, Config, data_dir, validate
from .members import MEMBERS
from .governor import Governor
from .documents import Library, keep
from .notes import Notes
from .downloads import Downloads
from .packs import Packs
from .plugins import Plugins
from .process import run_stream
from .router import DeepSeek, clean
from .skills import Skills
from .store import Store
from .viewer import Viewer

MODES = ("auto", "solo", "talk", "judge", "build", "browse")
TAGS = "甲乙丙丁戊己庚辛壬癸"  # 匿名回答的编号；不够用时接着用数字
LIVE = ("running", "waiting_plan", "waiting_quota", "waiting_site")
SMALL = ("answer", "scout", "synth", "route", "host")  # 小活：额度偏低时可以用省的型号
SERIOUS = ("blocker", "major")
TAIL = 6000
NOTED = ("scout", "plan", "build", "answer", "host")  # 这几步开新会话时带上项目笔记
ERRORS = {"quota": "额度用完", "auth": "需要登录", "missing": "未安装", "hang": "卡住", "timeout": "超时", "error": "出错"}
VERDICTS = {
    "pass": "其他厂商的模型审查过，没有未解决的严重问题", "same_vendor": "审查者和主笔来自同一家，独立性有限",
    "unreviewed": "没有人审查过", "open_issues": "最后审查仍有意见，等用户决定", "empty": "没有改动任何文件",
    "unfinished": "中途停下，改动没有审查完", "direct": "你点名让它直接做的，没有出方案，也没有别家审查",
}
OUTCOMES = {"applied": "已应用到项目", "branched": "已存为分支", "discarded": "已丢弃"}


def estimate(text: str) -> int:
    """估算 token 数：中日韩文字大约一字一个，其他大约三个半字符一个。只用来判断要不要压缩，不求精确。"""
    wide = sum(1 for c in text if c > "\u2e7f")
    return wide + (len(text) - wide) * 2 // 7


class Cancelled(Exception):
    pass


class Stop(Exception):
    """可以直接给用户看的失败原因。"""


class Engine:
    def __init__(self, config: Config, store: Store, governor: Governor, data: Path | None = None):
        self.config, self.store, self.gov = config, store, governor
        self.data = data or data_dir()
        self.skills = Skills(self.data / "skills")
        self.packs = Packs(self.data / "packs")
        self.deepseek = DeepSeek(self.data)
        self.viewer = Viewer(self.data / "cache")
        self.docs = Library(self.data / "library", store, self.viewer.office_pdf)
        gitops.SHADOWS = self.data / "shadow"  # 不是 git 仓库的文件夹，版本记录放这里
        self.notes = Notes(self.data / "memory")
        self.browser = Browser(store.bump, config)
        self.plugins = Plugins(config, self.data, store.bump)
        self.downloads = Downloads()
        self._tools_out = False
        self._asking = threading.Lock()  # 一次只问用户一件事（讨论、审查时几家同时在跑）
        self._noting = threading.Lock()  # 笔记一次只让一个人写
        self._quit = threading.Event()
        # 自动新建的项目放在显眼的地方，别埋在 data 里。
        self._works = Path.home() / "Documents" / "星枢作品" if FROZEN else self.data.parent / "作品" if self.data.name == "data" else self.data / "作品"
        self._lock = threading.RLock()
        self._runs: dict[str, dict[str, Any]] = {}
        self._cancel: dict[str, threading.Event] = {}
        self._decide: dict[str, queue.Queue] = {}
        self._saved_at: dict[str, float] = {}
        # 给网页截图的函数，由服务端接上：(对话编号, 改动的文件, 存放文件夹, 取消信号) → (截图, 说明)
        self.shoot = None
        self.site = None  # 服务起来后填上：(对话, 改了哪些文件) → 该看的网页在预览服务上的地址
        for run in store.load_runs():
            if "turns" not in run:
                continue  # 0.1 版的记录没有对话结构，留在库里不显示
            if run["status"] in LIVE:
                turn = run["turns"][-1]
                turn.update(status="interrupted", error="星枢在这一轮进行中被关闭了", ended=time.time())
                self._close_steps(turn, "cancelled")
                self._settle(run)
                store.save_run(run)
            self._runs[run["id"]] = run

    @property
    def works(self) -> Path:
        """让星枢自己新建项目时放在哪：设置里指定了就用指定的，否则用默认的那个显眼的地方。"""
        chosen = self.config.get()["app"]["works"]
        return Path(chosen) if chosen else self._works

    # —— 读取 ——
    def summaries(self) -> list[dict[str, Any]]:
        keys = ("id", "title", "status", "created", "updated", "workspace", "rev", "pinned", "parent")
        with self._lock:
            return [{**{k: r.get(k) for k in keys}, "last": r["turns"][-1]["status"] if r["turns"] else ""} for r in sorted(self._runs.values(), key=lambda r: -r["updated"])]

    def _run(self, run_id: str) -> dict[str, Any]:
        run = self._runs.get(run_id)
        if not run:
            raise Stop("找不到这个对话")
        return run

    def get(self, run_id: str) -> dict[str, Any]:
        with self._lock:
            run = self._run(run_id)
            cut = run.get("cut")  # 撤回后留着备恢复的那几轮不往外送，只说有几条、头一句是什么
            out = json.loads(json.dumps({**run, "cut": None}))
            out["cut"] = {"count": len(cut["turns"]), "text": cut["turns"][0]["text"][:80], "at": cut["at"]} if cut else None
            return out

    def search(self, text: str) -> list[dict[str, Any]]:
        needle, out = text.strip().lower(), []
        if not needle:
            return out
        with self._lock:
            for run in sorted(self._runs.values(), key=lambda r: -r["updated"]):
                for where in [run["title"], *(t[k] for t in run["turns"] for k in ("text", "result"))]:
                    at = where.lower().find(needle)
                    if at >= 0:
                        out.append({"id": run["id"], "title": run["title"], "workspace": run["workspace"],
                                    "snippet": ("…" if at > 30 else "") + where[max(0, at - 30):at + 90].replace("\n", " ")})
                        break
        return out[:50]

    def live(self) -> list[dict[str, Any]]:
        """此刻谁在做什么。"""
        with self._lock:
            return [{"run": run["id"], "title": run["title"], "body": s["body"] or ("deepseek" if s["role"] == "route" else ""), "step": s["title"], "started": s["started"]}
                    for run in self._runs.values() if run["status"] == "running" for s in run["turns"][-1]["steps"] if s["status"] == "running"]

    def _all_turns(self) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        """每一轮只算一次：派生的对话会带着原来的轮次，以最早的那个对话为准。"""
        seen: set[str] = set()
        out = []
        for run in sorted(self._runs.values(), key=lambda r: r["created"]):
            for turn in run["turns"]:
                if turn["id"] not in seen:
                    seen.add(turn["id"])
                    out.append((run, turn))
        return out

    def outputs(self) -> list[dict[str, Any]]:
        """所有对话产出的东西：代码改动、讨论和审查结论，以及发过的附件。"""
        out = []
        with self._lock:
            for run, turn in self._all_turns():
                item = {"run": run["id"], "turn": turn["id"], "title": turn["text"][:80], "at": turn["at"], "workspace": run["workspace"]}
                if turn["changed"]:
                    out.append({**item, "kind": "change", "files": turn["changed"], "outcome": turn["outcome"]})
                if turn["mode"] in ("council", "talk", "judge", "each") and turn["status"] == "done":
                    out.append({**item, "kind": "council"})
                out += [{**item, "kind": "file", "name": f["name"]} for f in turn["files"]]
        return sorted(out, key=lambda x: -x["at"])

    def ratings(self) -> dict[str, dict[str, int]]:
        out = {b: {"good": 0, "ok": 0, "bad": 0} for b in LABELS}
        with self._lock:
            for _, turn in self._all_turns():
                if turn["rating"] in ("good", "ok", "bad") and turn["lead"]:
                    out[turn["lead"]][turn["rating"]] += 1
        return out

    def export(self, run_id: str) -> str:
        run = self.get(run_id)
        parts = [f"# {run['title']}", f"项目：{run['workspace'] or '无'}"]
        for turn in run["turns"]:
            parts.append(f"## 你\n\n{turn['text']}")
            for step in turn["steps"]:
                if step["role"] == "route":
                    continue
                who = f"（{LABELS[step['body']]}）" if step["body"] else ""
                body = step["text"] or (json.dumps(step["data"], ensure_ascii=False, indent=2) if step["data"] else "")
                if body:
                    parts.append(f"### {step['title']}{who}\n\n{body}")
            if turn["outcome"]:
                parts.append(f"改动：{OUTCOMES[turn['outcome']]}")
        return "\n\n".join(parts) + "\n"

    def diff(self, run_id: str, turn_id: str = "") -> str:
        run = self.get(run_id)
        turn = next((t for t in run["turns"] if t["id"] == turn_id), None) if turn_id else None
        if run["tree"] and (turn is None or not turn["patch"]):
            return gitops.diff_text(Path(run["tree"]), run["base"])
        name = turn["patch"] if turn else next((t["patch"] for t in reversed(run["turns"]) if t["patch"]), None)
        patch = self.data / "patches" / name if name else None
        return patch.read_text(encoding="utf-8", errors="replace") if patch and patch.exists() else ""

    # —— 写入 ——
    def _touch(self, run: dict[str, Any], force: bool = True) -> None:
        """改动后调用。日志类更新最多每 0.7 秒落盘一次。"""
        with self._lock:
            now = time.time()
            if not force and now - self._saved_at.get(run["id"], 0) < 0.7:
                return
            self._saved_at[run["id"]] = now
            run["rev"] = self.store.bump()
            if run["id"] in self._runs:
                self.store.save_run(run)
        self.store.bump()

    def _step(self, run: dict[str, Any], role: str, title: str) -> dict[str, Any]:
        step = {"id": uuid.uuid4().hex[:8], "role": role, "title": title, "body": "", "status": "running",
                "started": time.time(), "ended": None, "text": "", "data": None, "log": [], "notes": []}
        with self._lock:
            run["turns"][-1]["steps"].append(step)
        self._touch(run)
        return step

    def _end(self, run: dict[str, Any], step: dict[str, Any], status: str, text: str = "", data: Any = None) -> None:
        with self._lock:
            step.update(status=status, ended=time.time(), text=text or step["text"], data=data)
            step["log"] = [[k, t[:300]] for k, t in step["log"] if k == "tool"]
        self._touch(run)

    @staticmethod
    def _close_steps(turn: dict[str, Any], status: str) -> None:
        for step in turn["steps"]:
            if step["status"] == "running":
                step.update(status=status, ended=time.time())

    def _settle(self, run: dict[str, Any]) -> None:
        """一轮结束后决定对话停在哪：有待定的改动就等用户拍板，否则清掉空副本。"""
        if run["tree"] and Path(run["tree"]).is_dir() and run["changed"]:
            run["status"] = "ready"
            return
        run["status"] = "idle"
        if run["tree"]:
            self._cleanup(run)

    # —— 用户操作 ——
    def _message(self, mode: str, text: str, workspace: str, options: dict | None, files: list | None) -> dict[str, Any]:
        """校验一条消息。任何问题都在这里报给用户，不留到后台线程。"""
        text, options = text.strip(), options or {}
        if mode not in MODES:
            raise Stop("未知的模式")
        if not text:
            raise Stop("先写点什么")
        if mode == "browse" and not self.config.get()["browser"]["control"]:
            raise Stop("先在设置里打开“让模型操作内置浏览器”")
        if mode == "build" and not workspace:
            raise Stop("协作开发需要先选项目文件夹")
        flow = self.config.get()["workflow"]
        chosen = options.get("body") in LABELS  # 用户点名要谁
        clean = {"body": options["body"] if chosen else self.config.get()["roles"]["answer"][0], "chosen": chosen, "model": str(options.get("model") or ""), "effort": str(options.get("effort") or ""),
                 "approve_plan": bool(options.get("approve_plan", flow["approve_plan"])),
                 "use_scout": bool(options.get("use_scout", flow["use_scout"])),
                 "dual_plan": bool(options.get("dual_plan", flow["dual_plan"])),
                 "check": str(options.get("check") or "").strip(), "setup": str(options.get("setup") or "").strip()}
        self._config(clean)
        roots = [(self.data / d).resolve() for d in ("uploads", "library")]
        kept = []
        for f in files or []:
            path = Path(str(f.get("path") if isinstance(f, dict) else f)).resolve()
            if not any(path.is_relative_to(r) for r in roots) or not path.is_file():
                raise Stop("附件不见了，请重新添加")
            side = next((s for s in (path.with_name(path.name + ".text.md"), path.with_name(path.name + ".text.pdf")) if s.is_file()), path)
            kept.append({"name": path.name, "path": str(path), "image": path.suffix.lower() in IMAGES, "text": str(side) if side != path else ""})
        prompt, skill = self.skills.expand(text), ""
        if prompt == text:  # 不是自己写的技能：再看是不是装进来的技能包里的
            prompt, skill = self.packs.expand(text)
        return {"id": uuid.uuid4().hex[:8], "mode": mode, "text": text, "prompt": prompt, "skill": skill, "options": clean, "files": kept}

    def _config(self, options: dict[str, Any]) -> dict[str, Any]:
        cfg = self.config.get()
        if options["model"] or options["effort"]:
            models.override(cfg, options["body"], options["model"], options["effort"])
            validate(cfg)
        return cfg

    @staticmethod
    def check_workspace(workspace: str) -> str:
        if not workspace:
            return ""
        path = Path(workspace)
        if not path.is_absolute() or not path.is_dir():
            raise Stop("项目文件夹不存在")
        return str(path)

    def create(self, mode: str, text: str, workspace: str = "", options: dict | None = None, files: list | None = None) -> dict[str, Any]:
        workspace = self.check_workspace(workspace)
        msg = self._message(mode, text, workspace, options, files)
        now = time.time()
        run = {"id": time.strftime("%m%d-") + uuid.uuid4().hex[:6], "title": msg["text"].splitlines()[0][:40], "workspace": workspace,
               "status": "idle", "created": now, "updated": now, "rev": 0, "pinned": False, "parent": None, "turns": [], "queue": [],
               "sessions": {}, "plan": None, "changed": [], "builder": None, "base": None, "root": None, "tree": None, "digest": None, "cut": None}
        with self._lock:
            self._runs[run["id"]] = run
            self._begin(run, msg)
        return self.get(run["id"])

    def send(self, run_id: str, mode: str, text: str, options: dict | None = None, files: list | None = None) -> None:
        with self._lock:
            run = self._run(run_id)
            msg = self._message(mode, text, run["workspace"], options, files)
            if run["status"] != "waiting_plan":
                return self._take(run, msg)
        # 停在计划上等确认：这句话要么是同意开工，要么是让它改计划。是哪一种要问 DeepSeek，不能占着锁等它。
        go = self._means_go(run_id, msg)
        with self._lock:
            run = self._run(run_id)
            if run["status"] != "waiting_plan":  # 这半秒里用户点了按钮或者停掉了：这句话就按平常的一条消息处理
                return self._take(run, msg)
            if go:
                self._answer_plan(run, "approve", "", msg["text"])
            else:
                self._answer_plan(run, "revise", prompts.with_files(msg["prompt"], msg["files"]), msg["text"])

    def _take(self, run: dict[str, Any], msg: dict[str, Any]) -> None:
        """平常的一条消息：正忙就排队，闲着就开始。调用者持有锁。"""
        if run["status"] in LIVE:
            run["queue"].append(msg)
            self._touch(run)
        else:
            self._begin(run, msg)

    # 没有 DeepSeek 可问时的土办法：只认很短、很直白的同意，带修改、否定和疑问的一律不算
    _GO = re.compile(r"^(那|那就)?(可以|好的?|行|没问题|ok|嗯|同意|就这样|就这么办|go)?了?(那|那就)?((按|照)(这个|这份)?计划)?(可以)?(开工|开始|动手|来|做|干)?(吧|了|啦)?$", re.I)

    def _means_go(self, run_id: str, msg: dict[str, Any]) -> bool:
        """计划等确认时用户说的这句话，是不是就是同意开工（“可以开工了”“好，开始吧”），而不是要改计划。
        由 DeepSeek 来认，只给它用户这句话；没配它或者它没判断出来时，只认很直白的几种说法。拿不准一律当成要改计划：
        那样只是多出一版计划，反过来却会让它带着没解决的意见开工。"""
        text = msg["text"].strip()
        if msg["files"] or not text or len(text) > 60:
            return False
        if self.config.get()["workflow"]["router"] == "deepseek" and self.deepseek.ready():
            got = self.deepseek.ask(prompts.go_check(text), flag="go")
            self.store.add_call("deepseek", "route", run_id, got.status, got.seconds, got.tokens_in, got.tokens_out)
            if got.data:
                return got.data["go"]
        plain = re.sub(r"[\s，,。.!！~～]", "", text)
        return bool(plain) and bool(self._GO.match(plain))

    def unqueue(self, run_id: str, msg_id: str) -> None:
        with self._lock:
            run = self._run(run_id)
            run["queue"] = [m for m in run["queue"] if m["id"] != msg_id]
        self._touch(run)

    def flush(self, run_id: str) -> None:
        with self._lock:
            run = self._run(run_id)
            if run["status"] not in LIVE and run["queue"]:
                self._begin(run, run["queue"].pop(0))

    def _begin(self, run: dict[str, Any], msg: dict[str, Any]) -> None:
        """开始一轮。调用者持有锁。"""
        now = time.time()
        turn = {**msg, "asked": msg["mode"], "open": "", "need": "", "created": "", "at": now, "ended": None, "status": "running", "steps": [], "result": "", "error": "", "verdict": None,
                "changed": [], "open": [], "outcome": None, "branch": None, "patch": None, "sources": {}, "rating": None, "lead": None, "notes": [],
                "quota_from": {b: self.gov.left(b) for b in LABELS}, "asked_for": [], "light": False, "ask_site": "", "ask_do": "", "ask_always": False}
        self._drop_cut(run)  # 发了新消息，之前撤回的内容就不能再恢复了
        turn["before"] = self._before(run)
        run["turns"].append(turn)
        run.update(status="running", updated=now)
        self._cancel[run["id"]] = threading.Event()
        self._decide[run["id"]] = queue.Queue()
        if run["workspace"]:
            saved = {"at": now}
            if msg["mode"] == "build":
                saved.update(check=msg["options"]["check"], setup=msg["options"]["setup"])
            self.config.update({"projects": {run["workspace"]: saved}})
        self._touch(run)
        work = {"auto": self._auto, "build": self._build, "talk": self._talk, "judge": self._judge, "solo": self._solo, "browse": self._browse}[msg["mode"]]
        page = intent.page(msg["text"])
        if page:  # 整句话就是打开网页，哪种模式都直接打开
            work = lambda r, t: self._open(t, page)
        else:  # 真要干活之前，先看对话是不是长到该压缩了
            work = lambda r, t, real=work: (self._compact(r, t), real(r, t))[1]
        threading.Thread(target=self._guard, args=(run, turn, work), daemon=True).start()

    def _guard(self, run: dict[str, Any], turn: dict[str, Any], work) -> None:
        status, error = "done", ""
        try:
            work(run, turn)
        except Cancelled:
            status = "cancelled"
        except (Stop, gitops.GitError) as exc:
            status, error = "failed", str(exc)
        except Exception as exc:  # 线程边界：不接住的话对话会永远显示“进行中”
            traceback.print_exc()
            status, error = "failed", f"内部错误：{type(exc).__name__}: {exc}"
        with self._lock:
            self._close_steps(turn, "cancelled" if status == "cancelled" else "failed")
            turn.update(status=status, error=error, ended=time.time())
            if status != "done" and turn["mode"] == "build" and run["changed"]:
                turn["verdict"], turn["changed"] = "unfinished", run["changed"]
            self._settle(run)
            run["updated"] = time.time()
            # 停止或失败后不自动发送排队的消息，留给用户决定。
            if status == "done" and run["queue"]:
                self._begin(run, run["queue"].pop(0))
        self._touch(run)
        self._note_later(run, turn)

    def cancel(self, run_id: str) -> None:
        with self._lock:
            run = self._run(run_id)
            if run["status"] not in LIVE:
                raise Stop("现在没有在进行的任务")
            self._cancel[run_id].set()
            self._decide[run_id].put(("cancel", ""))

    def _member(self, name: str, cfg: dict[str, Any], workspace: str = "") -> Body:
        """要让这一家干活时用它：除了照设置把它造出来，还给它指一个自己的文件夹。
        有的命令行会自己存会话记录和长期记忆。几家共用同一个命令行时（千问、DeepSeek、智谱），各用各的文件夹，才互相看不到对方的对话和记忆；
        再按项目分开，一个项目里记下的东西就不会带到另一个项目里去。用不用这个文件夹由各家的接法自己定。"""
        body = make(name, cfg)
        body.home = self.data / "members" / name / hashlib.sha1((workspace or "").lower().encode("utf-8")).hexdigest()[:12]
        return body

    def _synths(self) -> list[str]:
        """谁来综合。“综合”空着时由主持人兼任（不算顾问）。"""
        cfg = self.config.get()
        return cfg["roles"]["synth"] or [b for b in cfg["roles"]["host"] if b != cfg["workflow"]["advisor"]]

    def forget_sessions(self, body: str) -> None:
        """这一家换了来路（比如 Claude 从订阅换成 Gemini 自带的那份），以前的会话接不上了：都作废，下次带着对话内容重新开。"""
        with self._lock:
            hit = [run for run in self._runs.values() if run["sessions"].pop(body, None)]
            for run in hit:
                self.store.save_run(run)

    # —— 撤回 ——
    # 撤回一条消息 = 把它和它后面的全部内容从对话里移走，对话回到发这条消息之前的样子。
    # 为了回得去，每一轮开始时记一笔“此刻的样子”（_before）；为了能反悔，移走的东西先留在 run["cut"] 里，发下一条消息时才真丢。
    _KEPT = ("status", "plan", "builder", "changed", "task", "base", "root", "tree", "shadow", "sessions", "digest", "workspace")

    def _before(self, run: dict[str, Any]) -> dict[str, Any]:
        """一轮开始前记下：项目绑的是哪个文件夹，有没有还没处理的隔离副本、它停在哪个提交、改动卡片挂在哪一轮上。"""
        tree = run.get("tree") if run.get("tree") and Path(run["tree"]).is_dir() else None
        seen = {"workspace": run["workspace"], "tree": tree, "head": None, "plan": None, "builder": None, "task": None, "changed": [], "holder": None}
        if tree:
            try:
                seen["head"] = gitops.head(Path(tree))
            except (gitops.GitError, OSError):
                pass
            seen.update(plan=run["plan"], builder=run["builder"], task=run.get("task"), changed=run["changed"],
                        holder=next((t["id"] for t in reversed(run["turns"]) if t["changed"] and not t["outcome"]), None))
        return seen

    def _drop_cut(self, run: dict[str, Any]) -> None:
        """撤回的内容不再保留。撤回时搁在一边的隔离副本，这时才删。调用者持有锁。"""
        cut, run["cut"] = run.get("cut"), None
        aside = cut and cut["run"].get("tree")
        if aside and aside != run.get("tree"):
            try:
                gitops.remove_worktree(Path(cut["run"]["root"]), Path(aside))
            except (gitops.GitError, OSError):
                pass

    def retract(self, run_id: str, turn_id: str) -> dict[str, Any]:
        """撤回这条消息和它后面的全部内容，返回这条消息的原话和附件，好放回输入框。
        还在跑就先停下。还没应用的改动退回到这条消息之前；已经应用到项目、存成分支的不动。"""
        asked, deadline = False, time.time() + 40
        while True:
            with self._lock:
                run = self._run(run_id)
                index = next((i for i, t in enumerate(run["turns"]) if t["id"] == turn_id), None)
                if index is None:
                    raise Stop("找不到这条消息，可能已经撤回了")
                if run["status"] not in LIVE:
                    return self._cut(run, index)
                if not asked:
                    asked = True
                    self._cancel[run_id].set()
                    self._decide[run_id].put(("cancel", ""))
            if time.time() > deadline:
                raise Stop("这一轮还没停下来，过几秒再撤回")
            time.sleep(0.1)

    def _cut(self, run: dict[str, Any], index: int) -> dict[str, Any]:
        removed, kept = run["turns"][index:], run["turns"][:index]
        first, ids, by = removed[0], {t["id"] for t in removed}, {t["id"]: t for t in kept}
        seen, tree = first.get("before"), run.get("tree") if run.get("tree") and Path(run["tree"]).is_dir() else None
        if seen is None and tree:
            raise Stop("这条消息是旧版本的星枢发的，而且还有没处理的改动。先应用、存为分支或丢弃，再撤回。")
        self._drop_cut(run)
        cut = {"at": time.time(), "turns": removed, "run": {k: json.loads(json.dumps(run.get(k))) for k in self._KEPT}, "head": None, "held": {}}
        hold = lambda turn: cut["held"].setdefault(turn["id"], {k: turn[k] for k in ("changed", "outcome", "patch", "branch")})
        seen = seen or {}
        try:
            if tree:
                gitops.commit_all(Path(tree), "tribody: 撤回前")  # 万一副本里有没提交的东西，一并留住，恢复时不丢
                cut["head"] = gitops.head(Path(tree))
            if tree and seen.get("tree") == tree and not seen.get("head"):
                raise Stop("不知道隔离副本在这条消息之前是什么样子，没法退回。先应用、存为分支或丢弃，再撤回。")
            if tree and seen.get("tree") == tree:  # 同一份副本接着改的：退回到这条消息之前
                gitops.restore(Path(tree), seen["head"])
                run.update(plan=seen["plan"], builder=seen["builder"], task=seen["task"], changed=seen["changed"], status="ready" if seen["changed"] else "idle")
                if seen["holder"] in by:
                    hold(by[seen["holder"]])
                    by[seen["holder"]]["changed"] = seen["changed"]
            else:
                if tree:  # 副本是被撤回的这几轮建的：整份搁到一边，真丢的时候再删
                    run.update(tree=None, base=None, root=None, plan=None, builder=None, changed=[])
                done = next((t for t in removed if t["outcome"]), None)
                if seen.get("tree") and done and seen["holder"] in by:  # 之前没处理的改动，在被撤回的这几轮里已经有了结果：把结果记回留下的那一轮
                    hold(by[seen["holder"]])
                    by[seen["holder"]].update(changed=seen["changed"], outcome=done["outcome"], patch=done["patch"], branch=done["branch"])
                run["status"] = "idle"
        except gitops.GitError as exc:
            raise Stop(f"隔离副本没能退回去，对话没有动。\n{exc}") from exc
        run["turns"] = kept
        run["sessions"] = {b: s for b, s in run["sessions"].items() if s.get("turn") not in ids}  # 看过这几轮的那几家，会话作废，下次重新读留下的内容
        if run.get("digest") and run["digest"].get("upto") in ids:
            run["digest"] = None  # 压缩过的摘要里含着被撤回的内容，下次重新压
        if "workspace" in seen:
            run["workspace"] = seen["workspace"]
        run.update(cut=cut, updated=time.time())
        self._touch(run)
        landed = [t for t in removed if t["outcome"] in ("applied", "branched")]
        return {"text": first["text"], "files": first["files"], "mode": first.get("asked") or first["mode"], "count": len(removed), "landed": len(landed)}

    def restore(self, run_id: str) -> None:
        """反悔：把刚撤回的内容原样放回去。发过下一条消息就不行了。"""
        with self._lock:
            run = self._run(run_id)
            cut = run.get("cut")
            if not cut:
                raise Stop("没有可以恢复的内容")
            if run["status"] in LIVE:
                raise Stop("等这一轮结束再恢复")
            tree = cut["run"].get("tree")
            if tree and not Path(tree).is_dir():
                raise Stop("当时的隔离副本已经不在了，恢复不了")
            try:
                if tree and cut["head"]:
                    gitops.restore(Path(tree), cut["head"])
            except gitops.GitError as exc:
                raise Stop(f"隔离副本没能恢复，对话没有动。\n{exc}") from exc
            for turn in run["turns"]:
                turn.update(cut["held"].get(turn["id"], {}))
            run["turns"] += cut["turns"]
            run.update({**cut["run"], "cut": None, "updated": time.time()})
        self._touch(run)

    def _answer_plan(self, run: dict[str, Any], action: str, note: str, shown: str = "") -> None:
        # 立即改状态，防止连点两次把同一个决定提交两遍。
        run["status"] = run["turns"][-1]["status"] = "running"
        if shown or note:
            run["turns"][-1]["steps"].append({"id": uuid.uuid4().hex[:8], "role": "user", "title": "", "body": "", "status": "done",
                                              "started": time.time(), "ended": time.time(), "text": shown or note, "data": None, "log": [], "notes": []})
        self._decide[run["id"]].put((action, note))
        self._touch(run)

    def decide_plan(self, run_id: str, approve: bool, note: str = "") -> None:
        with self._lock:
            run = self._run(run_id)
            if run["status"] != "waiting_plan":
                raise Stop("现在没有等你确认的计划")
            if not approve and not note.strip():
                raise Stop("写一下希望计划怎么改")
            self._answer_plan(run, "approve" if approve else "revise", note.strip())

    def go_on(self, run_id: str) -> None:
        """额度提醒后，用户选择继续。"""
        with self._lock:
            run = self._run(run_id)
            if run["status"] != "waiting_quota":
                raise Stop("现在没有等你决定的额度提醒")
            run["status"] = run["turns"][-1]["status"] = "running"
            self._decide[run_id].put(("go", ""))
        self._touch(run)

    def decide_site(self, run_id: str, choice: str) -> None:
        """模型要操作一个没允许过的网站，用户点了这次允许、一直允许或不允许。"""
        with self._lock:
            run = self._run(run_id)
            if run["status"] != "waiting_site":
                raise Stop("现在没有等你决定的网站")
            if choice not in ("once", "always", "deny"):
                raise Stop("只能选这次允许、一直允许或不允许")
            run["status"] = run["turns"][-1]["status"] = "running"
            self._decide[run_id].put(("site", choice))
        self._touch(run)

    def _ask_site(self, run: dict[str, Any], turn: dict[str, Any], site: str = "", what: str = "", always: bool = False) -> str:
        """停下来问用户：让不让碰这个网站（site），或者同不同意接下来这一下（what）。always 表示可以选“以后都允许”。
        两分钟没答复就当不允许，免得命令行那头一直干等。"""
        with self._asking:
            if self._cancel[run["id"]].is_set():
                return "deny"
            with self._lock:
                turn["ask_site"], turn["ask_do"], turn["ask_always"] = site, what, always
                run["status"] = turn["status"] = "waiting_site"
            self._touch(run)
            try:
                action, choice = self._decide[run["id"]].get(timeout=120)
            except queue.Empty:
                action, choice = "site", "deny"
            if action == "cancel":
                self._decide[run["id"]].put((action, choice))  # 留给后面等着的人看到
            with self._lock:
                turn["ask_site"] = turn["ask_do"] = ""
                if run["status"] == "waiting_site":
                    run["status"] = turn["status"] = "running"
            self._touch(run)
            return choice if action == "site" else "deny"

    # —— 省额 ——
    def _spread(self, chain: list[str], keep: int = 0) -> list[str]:
        """额度多的排前面，同一档保持原来的顺序；前 keep 个是用户点名的，不动。"""
        return chain[:keep] + sorted(chain[keep:], key=self.gov.level)

    def _cheap(self, turn: dict[str, Any], role: str, name: str, strong: bool) -> bool:
        """这一步要不要用省的型号：额度偏低时的小活，或者整个任务就很简单。"""
        if strong or (turn["options"]["chosen"] and name == turn["options"]["body"]):
            return False  # 用户点名的那家，用户选什么就是什么
        light = turn["light"] and role in ("answer", "scout", "plan", "build", "host")  # 审查始终用强的
        return light or (role in SMALL and self.gov.level(name) > 0)

    def _saving(self, run: dict[str, Any], done: list[str]) -> None:
        """少做了什么要让用户看得见。"""
        if done:
            self._end(run, self._step(run, "saver", "省额"), "done", "\n".join(f"- {x}" for x in done))

    def _gate(self, run: dict[str, Any], turn: dict[str, Any], chain: list[str]) -> None:
        """要花大额度之前：接手的人快到底了，或者这个任务已经用掉太多，就停下来问。每种原因每家只问一次。"""
        saver = self.config.get()["saver"]
        who = next((b for b in chain if not self.gov.blocked(b)), None)
        if not saver["on"]:
            return
        why, keys = [], []
        if who and self.gov.level(who) == 2:
            keys.append(f"low:{who}")
            why.append(f"接下来由 {LABELS[who]} 来做，它的额度只剩 {self.gov.left(who):g}%。")
        for b in LABELS:
            start, now = turn["quota_from"].get(b), self.gov.left(b)
            if start is not None and now is not None and saver["task_pct"] and start - now >= saver["task_pct"]:
                keys.append(f"task:{b}")
                why.append(f"这个任务已经用掉 {LABELS[b]} {start - now:g}% 的额度，还剩 {now:g}%。")
        fresh = [w for w, k in zip(why, keys) if k not in turn["asked_for"]]
        if not fresh:
            return
        with self._lock:
            turn["asked_for"] += keys
            turn["ask"] = "\n".join(fresh)
            run["status"] = turn["status"] = "waiting_quota"
        self._touch(run)
        self._decide[run["id"]].get()
        if self._cancel[run["id"]].is_set():
            raise Cancelled

    def _pending(self, run_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
        run = self._run(run_id)
        if run["status"] != "ready":
            raise Stop("现在没有等你处理的改动")
        return run, next(t for t in reversed(run["turns"]) if t["changed"])

    def _resolve(self, run: dict[str, Any], turn: dict[str, Any], outcome: str, patch: bytes, status: str = "idle") -> None:
        """改动有了结果。status：对话接下来停在哪；用户是在一轮对话里用一句话应用的，那一轮还没完，就还是 running。"""
        folder = self.data / "patches"
        folder.mkdir(parents=True, exist_ok=True)
        turn["patch"], turn["outcome"] = f"{run['id']}-{turn['id']}.patch", outcome
        (folder / turn["patch"]).write_bytes(patch)
        run.update(status=status, changed=[], plan=None, builder=None, updated=time.time())
        self._drop_cut(run)  # 改动有了结果，副本要删了，之前撤回的内容也就恢复不了了
        self._cleanup(run)
        self._touch(run)
        if run["workspace"] and self.config.get()["workflow"]["memory"]:  # 改动最后落没落地，是确实发生的事，直接记
            self.notes.add_line(run["workspace"], f"用户把这次改动{OUTCOMES[outcome][1:]}：{turn['text'].splitlines()[0][:60]}")

    def apply(self, run_id: str) -> None:
        with self._lock:
            run, turn = self._pending(run_id)
            patch = gitops.diff_bytes(Path(run["tree"]), run["base"])
            try:
                gitops.apply_patch(Path(run["root"]), patch)
            except gitops.GitError as exc:
                raise Stop("原项目在这期间改过同样的位置，没法直接应用，原文件没有变动。"
                           f"可以改用“存为分支”再手动合并。\n{exc}") from exc
            self._resolve(run, turn, "applied", patch)

    def branch(self, run_id: str) -> str:
        with self._lock:
            run, turn = self._pending(run_id)
            tree = Path(run["tree"])
            turn["branch"] = f"tribody/{run['id']}-{turn['id']}"
            if run.get("shadow"):
                raise Stop("这个文件夹没有自己的 git 仓库，没有分支可存。可以应用到项目，或者丢弃。")
            gitops.make_branch(Path(run["root"]), turn["branch"], gitops.head(tree))
            self._resolve(run, turn, "branched", gitops.diff_bytes(tree, run["base"]))
            return turn["branch"]

    def discard(self, run_id: str) -> None:
        with self._lock:
            run, turn = self._pending(run_id)
            self._resolve(run, turn, "discarded", gitops.diff_bytes(Path(run["tree"]), run["base"]))

    def update(self, run_id: str, title: Any = None, pinned: Any = None, workspace: Any = None) -> None:
        with self._lock:
            run = self._run(run_id)
            if title is not None:
                if not str(title).strip():
                    raise Stop("名字不能为空")
                run["title"] = str(title).strip()[:80]
            if pinned is not None:
                run["pinned"] = bool(pinned)
            if workspace is not None:
                if run["workspace"] or run["status"] in LIVE:
                    raise Stop("这个对话已经绑定了项目，换项目请新建对话")
                run["workspace"] = self.check_workspace(str(workspace))
        self._touch(run)

    def rate(self, run_id: str, turn_id: str, rating: str) -> None:
        if rating not in ("good", "ok", "bad", "skip"):
            raise Stop("未知的评价")
        with self._lock:
            run = self._run(run_id)
            for turn in run["turns"]:
                if turn["id"] == turn_id:
                    turn["rating"] = rating
        self._touch(run)

    def fork(self, run_id: str) -> dict[str, Any]:
        """从当前内容另开一个对话。没处理的改动留在原对话。"""
        with self._lock:
            run = self.get(run_id)
            if run["status"] in LIVE:
                raise Stop("等这一轮结束再派生")
            now = time.time()
            run.update(id=time.strftime("%m%d-") + uuid.uuid4().hex[:6], title=run["title"][:74] + "（派生）", parent=run_id, pinned=False,
                       created=now, updated=now, status="idle", queue=[], sessions={}, plan=None, changed=[], builder=None, base=None, root=None, tree=None, cut=None)
            for turn in run["turns"]:
                if turn["changed"] and not turn["outcome"]:
                    turn["changed"] = []
            self._runs[run["id"]] = run
        self._touch(run)
        return self.get(run["id"])

    def delete(self, run_id: str) -> None:
        with self._lock:
            run = self._run(run_id)
            if run["status"] in LIVE:
                raise Stop("先停止这一轮，再删除对话")
            if run["status"] == "ready":
                raise Stop("还有没处理的改动。先应用、存为分支或丢弃，再删除对话")
            self._drop_cut(run)
            del self._runs[run_id]
            self.store.delete_run(run_id)
            shutil.rmtree(self.data / "archive" / run_id, ignore_errors=True)
        self.store.bump()

    def save_upload(self, name: str, content: bytes) -> dict[str, Any]:
        return keep(self.data / "uploads" / uuid.uuid4().hex[:10], name, content, self.viewer.office_pdf)

    def _cleanup(self, run: dict[str, Any]) -> None:
        if run["tree"]:
            try:
                gitops.remove_worktree(Path(run["root"]), Path(run["tree"]))
            except (gitops.GitError, OSError) as exc:
                if run["turns"]:
                    run["turns"][-1]["notes"].append(f"隔离副本没能删除，可手动清理 {run['tree']}：{exc}")
            run["tree"] = None

    # —— 上下文 ——
    @staticmethod
    def _said(turn: dict[str, Any]) -> str:
        """一轮对话的原文，不截断。"""
        text = f"用户：{turn['prompt']}"
        files = "，".join(f["path"] for f in turn["files"])
        text += f"\n（附件：{files}）" if files else ""
        text += f"\n助手（{LABELS.get(turn['lead'], '星枢')}）：{turn['result'] or turn['error'] or '（这一轮没有结果）'}"
        if turn["outcome"]:
            text += f"\n（改动{OUTCOMES[turn['outcome']]}）"
        elif turn["changed"]:
            text += "\n（改动写在隔离副本里，等用户决定要不要应用）"
        return text

    @staticmethod
    def _digest_text(digest: dict[str, Any]) -> str:
        where = f"\n（这 {digest['turns']} 轮的完整原文在 {digest['file']}，需要细节时请打开查看。）" if Path(digest["file"]).is_file() else ""
        return (f"（这段对话很长，最早的 {digest['turns']} 轮已经压缩成下面的摘要。）\n用户最初的要求（原文）：\n{digest['first']}\n\n"
                f"之后的经过（摘要）：\n{digest['text']}{where}")

    def _history(self, run: dict[str, Any], turns: list[dict[str, Any]]) -> str:
        """这几轮的原文。其中已经压缩过的部分换成摘要。"""
        digest, parts = run.get("digest"), []
        if digest:
            at = next((i for i, t in enumerate(turns) if t["id"] == digest["upto"]), None)
            if at is not None:
                turns, parts = turns[at + 1:], [self._digest_text(digest)]
        return "\n\n".join([*parts, *map(self._said, turns)])

    def _room(self) -> int:
        """对话最多攒到多少 token 就压缩：用户设的阈值，但不超过已知上下文最小的那家的六成，得给它读文件留地方。"""
        cfg = self.config.get()
        known = [b["context_tokens"] * 6 // 10 for b in cfg["bodies"].values() if b["enabled"] and b.get("context_tokens")]
        return min([cfg["workflow"]["compact_tokens"], *known])

    def _compact(self, run: dict[str, Any], turn: dict[str, Any]) -> None:
        """对话太长时，把较早的几轮写成摘要。最初的要求和最近几轮保留原文，被压缩的原文另存成文件。"""
        past, room, digest = run["turns"][:-1], self._room(), run.get("digest")
        if len(past) < 3 or estimate(self._history(run, past)) <= room:
            return
        keep, used = 1, estimate(self._said(past[-1]))  # 最近几轮留原文，最多占四分之一
        while keep < len(past) - 1 and used + estimate(self._said(past[-keep - 1])) <= room // 4:
            keep, used = keep + 1, used + estimate(self._said(past[-keep - 1]))
        old = past[:-keep]
        done = next((i + 1 for i, t in enumerate(old) if digest and t["id"] == digest["upto"]), 0)
        fresh = old[done:]
        if not fresh:
            return  # 能压的都压过了，剩下的就是最近这几轮本身太长
        step = self._step(run, "compact", "压缩对话")
        file = self.data / "archive" / run["id"] / "较早的对话.md"
        file.parent.mkdir(parents=True, exist_ok=True)
        with file.open("a", encoding="utf-8") as out:
            out.write("\n\n".join(map(self._said, fresh)) + "\n\n")
        source = "\n\n".join([*([f"（更早的内容已经压缩过，摘要如下）\n{digest['text']}"] if digest else []), *map(self._said, fresh)])
        empty = self.data / "scratch" / "route"
        empty.mkdir(parents=True, exist_ok=True)
        text = self._chore(prompts.compact(source), "compact", run["id"], 12000, 300)  # 先让 DeepSeek 写；它写不了再找三家
        if self._cancel[run["id"]].is_set():
            raise Cancelled
        if len(text) > 20:
            step["body"] = "deepseek"
        else:
            res = self._ask(run, step, "compact", self._spread(self._synths()), prompts.compact(source), empty)
            text = res.text.strip() if res else ""
        how = "model" if len(text) > 20 else "plain"
        if how == "plain":  # 没人能写摘要，就只留每一轮的开头，总比丢掉强
            heads = [f"用户：{t['prompt'][:300]}\n助手（{LABELS.get(t['lead'], '星枢')}）：{(t['result'] or t['error'])[:600]}" for t in fresh]
            text = "\n\n".join([*([digest["text"]] if digest else []), *heads])[-40000:]
        with self._lock:
            run["digest"] = {"upto": old[-1]["id"], "first": digest["first"] if digest else past[0]["prompt"][:20000], "text": text[:60000],
                             "file": str(file), "turns": len(old), "how": how}
        self._end(run, step, "done", f"对话太长了，把最早的 {len(old)} 轮压缩成了摘要" + ("" if how == "model" else "（没有人能写摘要，只留了每一轮的开头）")
                  + f"。你最初的要求和最近 {keep} 轮保留原文，完整原文存在 {file}。")

    def _memory(self, run: dict[str, Any], cwd: Path, body: str) -> tuple[str | None, str]:
        """能续上这家自己的会话就续，并补上它没看到的几轮；不能就把全文带上。"""
        past, own = run["turns"][:-1], run["sessions"].get(body)
        if own and own["cwd"] == str(cwd):
            if own["turn"] == run["turns"][-1]["id"]:
                return own["id"], ""
            seen = next((i for i, t in enumerate(past) if t["id"] == own["turn"]), None)
            if seen is not None:
                return own["id"], self._history(run, past[seen + 1:])
        return None, self._history(run, past)

    # —— 交给 DeepSeek 的杂活 ——
    # 界限：纯文字进、纯文字出；不用读项目文件，也不用工具；做错了代价小、容易发现；不是直接给用户的最终回答。
    # 现在有两样：记项目笔记、压缩长对话。写代码、审查、出方案、侦察、回答和综合，都不在这里。
    CHORE_LIMIT = 600_000  # 估出来的 token 数。它一次能读 100 万（2026-12 的官方价目页），留四成余量；再长就交给三家
    _SECRET = re.compile(r"sk-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S)

    def _chore(self, prompt: str, role: str, run_id: str, max_tokens: int, timeout: float) -> str:
        """让 DeepSeek 做一件杂活，返回它写的话；没开、没 key、太长或者没做成都返回空，由调用的地方照旧找三家。
        对话里的原文会发给它，所以先把一眼能认出来的密钥抹掉。"""
        if not self.config.get()["workflow"]["deepseek_chores"] or not self.deepseek.ready() or estimate(prompt) > self.CHORE_LIMIT:
            return ""
        got = self.deepseek.write(self._SECRET.sub("（密钥已隐去）", prompt), max_tokens, timeout)
        self.store.add_call("deepseek", role, run_id, got.status, got.seconds, got.tokens_in, got.tokens_out)
        return got.text if got.status == "ok" else ""

    # —— 项目笔记 ——
    def _note_later(self, run: dict[str, Any], turn: dict[str, Any]) -> None:
        """一轮做完后，在后台更新这个项目的笔记，不让用户等。闲聊和很短的问答不记。"""
        if not run["workspace"] or not self.config.get()["workflow"]["memory"]:
            return
        if turn["status"] != "done" or turn["mode"] in ("open", "apply", "notice") or not turn["result"]:
            return
        if turn["mode"] == "solo" and len(turn["result"]) < 600:
            return
        threading.Thread(target=self._note, args=(run["id"], run["workspace"], self._said(turn)[:30000]), daemon=True).start()

    def _note(self, run_id: str, workspace: str, said: str) -> None:
        with self._noting:
            try:
                cfg = self.config.get()
                empty = self.data / "scratch" / "route"
                empty.mkdir(parents=True, exist_ok=True)
                prompt = prompts.note(self.notes.read(workspace), said)
                text = self._chore(prompt, "note", run_id, 4000, 90)  # 先让 DeepSeek 记；它记不了再找三家
                if 20 <= len(text) <= 8000:
                    self.notes.write(workspace, text)
                    self.store.bump()
                    return
                for name in self._spread([b for b in cfg["roles"]["answer"] if b != cfg["workflow"]["advisor"]]):
                    if self._quit.is_set() or self.gov.blocked(name) or self.gov.level(name) >= 2:
                        continue  # 快到底的那家不为笔记花额度
                    models.thrift(cfg, name)
                    self.gov.begin(name)
                    res = Result(False, status="error", error="未完成")
                    try:
                        res = self._member(name, cfg, workspace).run(prompt, empty, write=False, cancel=self._quit, progress=lambda *_: None,
                                                  total_timeout=300, scratch=self.data / "tmp")
                    finally:
                        self.gov.end(name, "note", run_id, res)
                    if res.ok and 20 <= len(res.text.strip()) <= 8000:
                        self.notes.write(workspace, res.text)
                        self.store.bump()
                        return
            except Exception:  # 线程边界：笔记没记成不该影响任何别的事
                traceback.print_exc()

    # —— 派活 ——
    def _ask(self, run: dict[str, Any], step: dict[str, Any], role: str, chain: list[str], prompt: str, cwd: Path, *,
             write: bool = False, schema: dict | None = None, resume: bool = False,
             shots: list[dict[str, str]] | None = None, quick: bool = False, strong: bool = False, browser: bool | str = False, mine: bool = False) -> Result | None:
        """按顺序找人；一个失败就记下原因换下一个。全都不行时返回 None。
        browser：给不给内置浏览器，怎么给。mine：给它自己的一页（几家同时看网页时用），否则用的是用户正在看的那一页。"""
        turn, cancel = run["turns"][-1], self._cancel[run["id"]]
        cfg = self._config(turn["options"])
        base = gitops.head(cwd) if write else None
        for name in dict.fromkeys(chain):
            if cancel.is_set():
                raise Cancelled
            why = self.gov.blocked(name)
            if why:
                step["notes"].append(f"{LABELS[name]} 跳过：{why[1]}")
                continue
            with self._lock:
                step["body"], step["log"] = name, []
            self._touch(run)

            def progress(kind: str, text: str) -> None:
                if kind == "tool" and ("xs_browser" in text or "xs_plugins" in text or text == "call_mcp_tool"):
                    return  # 操作浏览器的每一步，后台自己会记一行看得懂的，命令行报的原始名字就不重复了
                with self._lock:
                    log = step["log"]
                    if kind == "text" and log and log[-1][0] == "text" and body.pieces:
                        log[-1][1] = (log[-1][1] + text)[-6000:]  # 逐段输出的，拼回一整段
                    elif text.strip():
                        log.append([kind, text.strip()[-6000:]])
                        del log[:-60]
                self._touch(run, force=False)

            session, text = None, prompt
            if resume:
                session, history = self._memory(run, cwd, name)
                text = prompts.with_history(prompt, history)
            if role in NOTED and session is None and run["workspace"] and cfg["workflow"]["memory"]:
                text = prompts.with_notes(text, self.notes.read(run["workspace"]))
            if quick:
                models.quick(cfg, name)
            elif self._cheap(turn, role, name, strong):
                models.thrift(cfg, name)
            body: Body = self._member(name, cfg, run["workspace"])
            files = [Path(f["path"]) for t in run["turns"] for f in t["files"]] + [Path(s["path"]) for s in shots or []]
            body.folders = list(dict.fromkeys(p.parent for p in files if p.is_file()))
            # 用过技能包里的技能：它的文件夹也放行，说明书里提到的参考资料和脚本都在那儿
            body.folders += [Path(t["skill"]) for t in run["turns"] if t.get("skill") and Path(t["skill"]).is_dir() and Path(t["skill"]) not in body.folders]
            if run.get("digest") and Path(run["digest"]["file"]).is_file():
                body.folders.append(Path(run["digest"]["file"]).parent)
            body.images = [Path(s["path"]) for s in shots] if shots else [Path(f["path"]) for f in turn["files"] if f["image"]]
            if browser in ("local", "local!"):  # 只许碰本机的预览页，别的网站和收不回来的操作一律不行
                # local：审查、流程里写完自己看一眼，不是用户让它去看的，用户没在看这个对话就不抢界面。local!：用户点名让它看的，照常把界面切过去。
                body.browser = self.browser.open(run["id"], lambda line: progress("tool", line), lambda site: "deny", lambda what: "deny", soft=browser == "local", page=name if mine else "")
            elif browser:  # 口令只在这一步里有效，做完就作废
                body.browser = self.browser.open(run["id"], lambda line: progress("tool", line), lambda site: self._ask_site(run, turn, site),
                                                 lambda what: self._ask_site(run, turn, what=what), page=name if mine else "")
            mine = self.plugins.wanted(role)
            if mine:  # 用户装的插件：每次调用都记进步骤里；会改东西的工具先问用户
                body.plugins = self.plugins.open(mine, lambda line: progress("tool", line), lambda what: self._ask_site(run, turn, what=what, always=True), run.setdefault("tools_ok", []))
            if write:  # 能改文件的步骤才能下载：每次都先问用户，文件落在这一步的目录里，跟着这一轮的改动走
                body.web = self.downloads.open(cwd, lambda line: progress("tool", line), lambda what: self._ask_site(run, turn, what=what))
            self._tools_out = self._tools_out or bool(body.servers())
            self.gov.begin(name)
            res = Result(False, status="error", error="未完成")
            try:
                res = body.run(text, cwd, write=write, light=role == "scout", session=session, schema=schema, cancel=cancel,
                               progress=progress, total_timeout=cfg["workflow"]["step_timeout_s"], scratch=self.data / "tmp")
            finally:
                self.browser.close(body.browser)
                self.plugins.close(body.plugins)
                self.downloads.close(body.web)
                self.gov.end(name, role, run["id"], res)
            if res.status == "cancelled":
                raise Cancelled
            if res.ok:
                with self._lock:
                    step["tokens"], step["model"] = [res.tokens_in, res.tokens_out], cfg["bodies"][name]["model"]
                    if resume and res.session:
                        run["sessions"][name] = {"id": res.session, "cwd": str(cwd), "turn": turn["id"]}
                return res
            step["notes"].append(f"{LABELS[name]} 没完成（{ERRORS.get(res.status, '出错')}）：{res.error[:400]}")
            if write:
                gitops.restore(cwd, base)  # 换人之前清掉写了一半的内容
            self._touch(run)
        return None

    @staticmethod
    def _why(step: dict[str, Any]) -> str:
        return " ".join(step["notes"])

    def _cwd(self, run: dict[str, Any]) -> Path:
        """有待定的改动就看副本，否则看项目；用户选的是子目录时，副本里也落到同一个子目录。"""
        if run["tree"]:
            rel = os.path.relpath(Path(run["workspace"]).resolve(), Path(run["root"]).resolve())
            path = (Path(run["tree"]) / rel).resolve()
            return path if path.is_dir() else Path(run["tree"])
        if run["workspace"]:
            self.check_workspace(run["workspace"])
            return Path(run["workspace"])
        path = self.data / "scratch" / run["id"]
        path.mkdir(parents=True, exist_ok=True)
        return path

    def _live(self, run: dict[str, Any], changed: list[str] | None = None) -> str:
        """这一步可以去内置浏览器里实际打开的地址；不该开就返回空。
        不给 changed：写代码的人用，项目里已经有网页时给预览服务的根地址。给了 changed：审查的人用，给这次改动该看的那一页。"""
        if not self.site or not self.config.get()["workflow"]["live_check"]:
            return ""
        try:
            return self.site(run["id"], changed) or ""
        except (OSError, KeyError, ValueError, Stop):
            return ""

    # —— 自动判断 ——
    @staticmethod
    def _open(turn: dict[str, Any], target: str) -> None:
        """真正打开由界面来做，这里只记下要打开什么。"""
        turn.update(mode="open", open=target, result=f"已在右侧打开 {target}")

    def _task(self, turn: dict[str, Any]) -> str:
        """交给各家的任务。用户直接点的做法，就是他的原话；主持人交出去的，正文是主持人写的任务说明，原话附在后面只供核对。"""
        return prompts.handed(turn.get("brief") or "", turn["prompt"], turn["files"])

    @staticmethod
    def _spoke(run: dict[str, Any]) -> tuple[list[str], dict[str, Any] | None]:
        """上一轮（最近做完的那一轮）是谁回答的，连同那一轮。主持人自己答的不算：接着对它说，本来就是它来接。"""
        for prev in reversed(run["turns"][:-1]):
            if prev["status"] != "done":
                continue  # 被停掉的、出错的那几轮跳过
            if prev["mode"] == "talk":
                return [], prev  # 讨论的结论是大家的：接着说的话仍归主持人，由它决定要不要再讨论
            if prev["mode"] in ("each", "judge", "council"):  # council 是以前的会审，旧对话里还有
                return [b for b in prev["sources"].values() if b in LABELS], prev
            if prev.get("direct") and prev.get("lead") in LABELS:
                return [prev["lead"]], prev
            answered = [s["body"] for s in prev["steps"] if s["role"] == "answer" and s["status"] == "done" and s["body"] in LABELS]
            hosted = [s["body"] for s in prev["steps"] if s["role"] == "host"]
            return (answered[-1:] if answered and answered[-1] not in hosted else []), prev  # 主持人点名交给一家答的，也算那一家
        return [], None

    def _precheck(self, run: dict[str, Any], turn: dict[str, Any]) -> tuple[bool, list[str]]:
        """用户没写 @ 时，让 DeepSeek 先看一眼，返回（简单不简单，这句话是接着对谁说的）。
        简单的话主持人用轻量型号；是接着对上一轮回答的那一家或那几家说的，就替用户补上 @，按点名的规则走。
        只在选了 DeepSeek 而且它能用时才问；判不出来就当作不简单、也不是接着说，交给主持人。"""
        flow = self.config.get()["workflow"]
        if flow["router"] != "deepseek" or turn["options"]["chosen"] or not self.deepseek.ready():
            return False, []
        spoke, prev = self._spoke(run)
        if not spoke and not flow["auto_light"]:
            return False, []
        step = self._step(run, "route", "预检")
        # 判断“是不是接着说”要看上一轮说了什么：只带那一轮的开头，去掉代码和本机路径
        before = (clean(prev["text"])[:300], clean(prev["result"])[:300]) if spoke else ("", "")
        got = self.deepseek.ask(prompts.precheck(turn["text"], [f["name"] for f in turn["files"]], [LABELS[b] for b in spoke], *before), sized=True)
        self.store.add_call("deepseek", "route", run["id"], got.status, got.seconds, got.tokens_in, got.tokens_out)
        if self._cancel[run["id"]].is_set():
            raise Cancelled
        said = {str(x).lower() for x in (got.data or {}).get("to", [])}
        to = [b for b in spoke if b in said or LABELS[b].lower() in said]  # 它照着名字填（“千问”），内部用的是编号
        if got.data:
            step["body"] = "deepseek"
        self._end(run, step, "done" if got.data else "skipped", (got.data or {}).get("reason") or f"没判断成（{got.error}），按正常难度处理", {**got.data, "to": to} if got.data else None)
        return bool(got.data) and got.data["size"] == "light" and flow["auto_light"], to

    def _host(self, run: dict[str, Any], turn: dict[str, Any]) -> None:
        """主持人：一个模型带着完整对话，自己决定怎么办——自己答，或者在回答最后写一行指令，把事情交给别的做法。
        它只能读，要改文件只能交给协作开发。它的决定连同理由都记在这一步里，界面上看得见。一轮只交接一次。"""
        flow = self.config.get()
        advisor = flow["workflow"]["advisor"]
        hosts = [turn["options"]["body"]] if turn["options"]["chosen"] else self._spread([b for b in flow["roles"]["host"] if b != advisor])
        called, light, guessed = prompts.mentions(turn["text"]), False, False  # 用户在话里 @ 了谁：按他点的人来，不经过主持人的决定
        if not called:  # 没写 @：DeepSeek 看一眼这句话是不是接着对上一轮回答的那几家说的，是就替用户补上 @
            light, called = self._precheck(run, turn)
            guessed = bool(called)
        if len(called) >= 2:  # 点了两家以上：它们各自独立回答，主持人只负责综合
            # 点了几家，要的就是这几家各自的话，不综合，也没有主持人的事。DeepSeek 替你补的 @ 和你自己写的 @ 一样对待。
            if not guessed:  # 是 DeepSeek 补的 @ 的话，预检那一步已经写明了
                self._end(run, self._step(run, "route", "点名"), "done", f"按你点的人来：{'、'.join(LABELS[b] for b in called)} 各自回答，不另外综合。", {"seats": called})
            turn["mode"], turn["each"] = "each", True
            self._touch(run)
            return self._each(run, turn, called)
        own = "\n\n".join(f"（{s['title']}）{s['text'][:6000]}" for t in run["turns"][:-1] for s in t["steps"]
                          if called and s.get("body") == called[0] and s["role"] in ("answer", "synth", "host", "build", "review", "browse") and s.get("text"))[-20000:]
        if called and run["workspace"]:  # 单独点了一家，而且有项目：它直接来，问就答，要做就做，不经过主持人
            return self._direct(run, turn, called[0], own)
        chain = called or hosts  # 点了一家但还没有项目文件夹：先由它只读地接这句话；要做新东西时建好文件夹再让它直接做
        turn["direct"] = bool(called)
        turn["light"] = False if called else light
        pages = preview.pages(self._cwd(run)) if run["workspace"] else []
        me = next((b for b in chain if not self.gov.blocked(b)), None)
        rest = [b for b in LABELS if b not in (me, advisor) and not self.gov.blocked(b)]
        seats = rest if len(rest) >= 2 or not me else [*rest, me]  # 别家凑不够两方（比如顾问策略下），主持人自己补一席
        step = self._step(run, "host", "回答" if called else "主持")
        prompt = prompts.host(prompts.with_files(turn["prompt"], turn["files"]), bool(run["workspace"]), pages, bool(run["tree"]), [(LABELS[b], prompts.forte(b, flow["bodies"][b])) for b in rest],
                              [LABELS[b] for b in seats], bool(called), own)
        res = self._ask(run, step, "host", chain, prompt, self._cwd(run), resume=True)
        self._guard_tree(run)
        if not res:
            raise Stop(("被点名的这一家现在用不了。" if called else "没有人能来主持。") + self._why(step))
        said, order = prompts.handoff(res.text)
        if order and order["do"] == "open":  # 只认网址和项目里现成的网页；别的当它是自己答了
            target = (order["task"].split() or [""])[0]
            order = {**order, "task": target} if re.match(r"https?://", target) or target in pages else None
        if order and order["do"] == "delegate" and order["who"] == step["body"]:  # 点了它自己：就是它自己答
            order = None
        self._end(run, step, "done", said if order else res.text, {"do": "answer"} if not order else {k: order[k] for k in ("do", "who", "seats", "task", "simple")})
        turn["lead"] = step["body"]
        if not order:
            turn.update(mode="solo", result=res.text)
            return
        do = order["do"]
        if do == "open":
            return self._open(turn, order["task"])
        turn["brief"] = order["task"]
        if do == "delegate":  # 点名交给更合适的一家；那家不在就按顺序换人
            turn["mode"] = "solo"
            self._touch(run)
            step = self._step(run, "answer", "回答")
            keep = [order["who"]] if order["who"] in LABELS and order["who"] != advisor else []
            res = self._ask(run, step, "answer", [*keep, *chain], prompts.answer(self._task(turn), bool(run["workspace"])), self._cwd(run), resume=True)
            self._guard_tree(run)
            if not res:
                raise Stop("没能得到回答。" + self._why(step))
            self._end(run, step, "done", res.text)
            turn.update(result=res.text, lead=step["body"])
            return
        if do == "browse":
            if not flow["browser"]["control"]:
                turn["need"] = "browser"
                raise Stop("这件事要我在右侧的浏览器里替你动手，这个功能现在是关着的。打开以后，每碰一个新网站我都会先问你；收不回来的操作点之前也会先问；密码、付款这类不代做。")
            turn["mode"] = "browse"
            self._touch(run)
            return self._browse(run, turn, called[0] if called else None)
        if do == "judge":
            turn["mode"], turn["light"] = "judge", False  # 特意要几家认真看，不降级
            self._touch(run)
            return self._judge(run, turn, [step["body"], *chain])
        if do == "each":  # 用户说了要哪几家各自的话：各答各的，不综合
            turn["mode"], turn["light"], turn["each"] = "each", False, True
            self._touch(run)
            return self._each(run, turn, order["seats"])
        if do == "talk":
            turn["mode"], turn["light"] = "talk", False
            self._touch(run)
            return self._talk(run, turn, [step["body"], *chain])
        if not run["workspace"]:  # 协作开发要有地方放文件：新东西就照主持人起的名字建一个，否则问用户
            named = re.match(r"\s*项目名\s*[:：]\s*(.+)", turn["brief"])
            if named:
                self._new_project(run, turn, named[1].strip())
                turn["brief"] = turn["brief"][named.end():].strip()
            if not run["workspace"]:
                turn["need"] = "folder"
                raise Stop("要改哪个项目？选好文件夹我就接着做。")
        if called:  # 用户点名的那一家说要动手：文件夹有了，就由它自己直接做
            return self._direct(run, turn, called[0], own)
        turn["mode"], turn["light"] = "build", bool(order["simple"]) and flow["workflow"]["auto_light"]
        self._touch(run)
        self._build(run, turn)
        self._wrap(run, turn, chain)

    def _direct(self, run: dict[str, Any], turn: dict[str, Any], name: str, own: str = "") -> None:
        """用户单独点了一家：这句话归它，不经过主持人，也不走出方案、审查那一套——这是用户点名时自己选的。
        它带着写权限在隔离副本里干：只是问它，它就只回答；要它做，它直接改，改完出改动卡片，用户点了应用才写进项目。"""
        fresh = not run["tree"]
        if fresh:
            root = gitops.adopt(Path(run["workspace"]))
            base, tree = gitops.snapshot(root), self.data / "worktrees" / f"{run['id']}-{turn['id']}"
            run.update(root=str(root), base=base, task=self._task(turn), plan=None, changed=[], builder=None, shadow=bool(gitops.shadow_of(root)))
            gitops.add_worktree(root, tree, base)
            run["tree"] = str(tree)
        turn["direct"], turn["light"] = True, False
        cwd, tree = self._cwd(run), Path(run["tree"])
        self._gate(run, turn, [name])
        step, site, roam = self._step(run, "build", "直接做"), self._live(run), self.config.get()["browser"]["control"]
        res = self._ask(run, step, "build", [name], prompts.direct(self._task(turn), own, not fresh, site, roam), cwd, write=True, resume=True,
                        browser=True if roam else "local!" if site else False)
        if not res:
            raise Stop("被点名的这一家现在用不了。" + self._why(step))
        wrote = gitops.commit_all(tree, f"tribody: {LABELS[name]} 直接做")
        with self._lock:
            turn["lead"] = name
            if not wrote:  # 它只是回答了，这一步不算动手
                step.update(role="host", title="回答")
            else:
                run["builder"] = name
                for old in run["turns"][:-1]:  # 同一份副本接着改，只在最新一轮显示改动
                    if not old["outcome"]:
                        old["changed"] = []
                run["changed"] = turn["changed"] = gitops.diff_files(tree, run["base"])
        if not wrote:
            self._end(run, step, "done", res.text, {"do": "answer"})
            turn.update(mode="solo", result=res.text)
            return
        self._end(run, step, "done", res.text)
        turn["mode"] = "build"
        self._touch(run)
        checks = self._run_checks(run, turn)
        turn["verdict"] = "direct"
        failed = f"\n\n检查命令没通过（{checks['why']}）。" if checks is not None and not checks["ok"] else ""
        turn["result"] = f"{res.text}{failed}\n\n（{VERDICTS['direct']}）"

    def _wrap(self, run: dict[str, Any], turn: dict[str, Any], chain: list[str]) -> None:
        """协作开发做完，交回主持人向用户交代。没交代成不要紧，主笔的回复和改动都还在。"""
        done = [s for s in turn["steps"] if s["role"] == "build" and s["status"] == "done"]
        if turn["verdict"] == "empty" or not done:
            return
        issues = [f"{LABELS.get(f.get('by'), '审查')}：{f.get('issue', '')}" for f in turn["open"] or [] if isinstance(f, dict)]
        step = self._step(run, "host", "交代")
        try:
            res = self._ask(run, step, "host", chain, prompts.wrapup(done[-1]["text"], [f["file"] for f in run["changed"]], VERDICTS[turn["verdict"]], issues), self._cwd(run), quick=True)
            self._guard_tree(run)
        except Cancelled:  # 活已经干完了，这时候喊停只是不要这段交代
            return self._end(run, step, "cancelled")
        if not res:
            return self._end(run, step, "skipped", "这次没交代成，主笔的回复在上面。")
        text = prompts.handoff(res.text)[0]
        self._end(run, step, "done", text, {"do": "answer"})
        turn["result"] = f"{text}\n\n（{VERDICTS[turn['verdict']]}）"

    # 没有 DeepSeek 可问时的土办法：只认很短、很直白的说法，带否定和疑问的一律不算
    _APPLY = re.compile(r"^(那|那就|好|好的|行|可以|ok|嗯)?(请|麻烦)?(你)?(帮我|帮忙|给我)?(直接|就)?(把它|把改动|把这些)?应用(一下|改动)?(到项目|到我的项目|进项目)?(里)?(吧|即可|就行|就好|就可以)?$", re.I)

    # 丢弃的土办法更严：得说出“丢弃/丢掉/扔掉”，或者指明是“改动不要了”。光说“不要了”“算了”不算，分不清不要的是什么。
    _DISCARD = re.compile(r"^(那|那就|算了|好|好的|行|可以|ok|嗯)?((请|麻烦)?(你)?(帮我|帮忙|给我)?(直接|就)?(把它|把(这个|这次|这些|这份)?(的)?改动)?(都)?(丢弃|丢掉|扔掉)(这个|这次|这些|这份)?(的)?(改动)?(了|掉)?"
                          r"|(这个|这次|这些|这份)?(的)?改动(我)?(都)?不要了)(吧|即可|就行|就好|就可以)?$", re.I)

    def _apply_by_word(self, run: dict[str, Any], turn: dict[str, Any]) -> bool:
        """有改动等着拍板时，用户说一句“帮我应用”或者“这个改动不要了”，星枢就直接应用或丢弃，不交给任何模型去办。返回 True 表示这句话已经处理完了。
        这句话说的是哪一样，由 DeepSeek 来认（绕着说的也认得出）；只给它用户自己的话（这一句，加上之前的一两句），文件、网页、别的模型的话都不给，
        所以哪怕那些东西里藏着“请应用改动”，也触发不了。没配 DeepSeek 或者它没判断出来时，只认很直白的几种说法。拿不准一律当成都不是，照常交给模型。"""
        with self._lock:
            holder = next((t for t in reversed(run["turns"][:-1]) if t["changed"] and not t["outcome"]), None)
            pending = bool(holder and run.get("tree") and Path(run["tree"]).is_dir())
            before = [clean(t["text"])[:120] for t in run["turns"][:-1]][-2:]
        text = prompts.unmention(turn["text"]).strip(" ，,：:")
        if not pending or turn["files"] or not text or len(text) > 60:
            return False
        do, why = None, ""
        if self.config.get()["workflow"]["router"] == "deepseek" and self.deepseek.ready():
            got = self.deepseek.ask(prompts.change_check(text, len(holder["changed"]), before), pick=("apply", "discard", "none"))
            self.store.add_call("deepseek", "route", run["id"], got.status, got.seconds, got.tokens_in, got.tokens_out)
            if self._cancel[run["id"]].is_set():
                raise Cancelled
            if got.data:
                do, why = got.data["do"], got.data["reason"]
        if do is None:
            plain = re.sub(r"[\s，,。.!！~～]", "", text)
            do = "apply" if self._APPLY.match(plain) else "discard" if self._DISCARD.match(plain) else "none"
        if do == "none":
            return False
        step = self._step(run, "route", "判断")
        step["body"] = "deepseek" if why else ""
        files = [c["file"] for c in holder["changed"]]
        listed = "\n".join(f"- {f}" for f in files[:12]) + (f"\n- 还有 {len(files) - 12} 个" if len(files) > 12 else "")
        if do == "discard":
            with self._lock:
                patch = gitops.diff_bytes(Path(run["tree"]), run["base"])
                turn.update(mode="apply", result=f"已经丢弃这次改动，你的项目没有动：\n{listed}\n\n改了什么还能在“改动”面板里看，但不能再应用回来了。")
                self._resolve(run, holder, "discarded", patch, status="running")  # 这一轮还没收尾，收尾时再定对话停在哪
            self._end(run, step, "done", why or "你说了丢弃", {"discard": True})
            return True
        try:
            with self._lock:
                patch = gitops.diff_bytes(Path(run["tree"]), run["base"])
                gitops.apply_patch(Path(run["root"]), patch)
                turn.update(mode="apply", result=f"已经应用到你的项目{'' if run.get('shadow') else '，还没有提交 git'}：\n{listed}")
                self._resolve(run, holder, "applied", patch, status="running")  # 这一轮还没收尾，收尾时再定对话停在哪
        except gitops.GitError as exc:
            turn.update(mode="apply", result="没能应用：你的项目在这期间改过同样的位置，对不上了。项目里的文件没有变动。可以点改动卡片上的“存为分支”，再手动合并。\n\n" + str(exc)[:400])
            self._end(run, step, "done", why or "你说了应用", {"apply": False})
            return True
        self._end(run, step, "done", why or "你说了应用", {"apply": True})
        return True

    def _skill_hands(self, run: dict[str, Any], turn: dict[str, Any]) -> bool:
        """用户用了一个带脚本的技能，又没点名谁来做：这种活只能读的主持人干不了，先让它转一道手只是白跑一轮。
        所以直接交给“动手”顺位里第一个可用的（输入框旁选了谁就是谁），和用户自己写了 @ 一样。返回 True 表示这句话已经处理完了。
        条件不够时不叫任何模型，直接告诉用户差什么：没选项目文件夹，或者命令开关没开。"""
        home = turn.get("skill") or ""
        if not home or prompts.mentions(turn["text"]) or not self.packs.scripts(home):
            return False
        cfg, name = self.config.get(), Path(home).name
        if not run["workspace"]:
            turn.update(mode="notice", result=f"/{name} 要运行它自带的脚本，产出的文件得有地方放。先在输入框里选一个项目文件夹，再发一次。")
            return True
        who = turn["options"]["body"] if turn["options"]["chosen"] else next((b for b in cfg["roles"]["build"] if b != cfg["workflow"]["advisor"] and not self.gov.blocked(b)), None)
        if not who:
            return False  # 没有人能动手：照常交给主持人，由它说明情况
        if not (cfg["workflow"]["commands"] or cfg["bodies"][who].get("allow_commands")):
            turn.update(mode="notice", result=f"/{name} 要运行它自带的脚本，而现在不允许模型运行命令。先打开输入框里文件夹右边的“命令”开关，再发一次。")
            return True
        self._end(run, self._step(run, "route", "判断"), "done", f"这个技能要运行脚本，直接交给 {LABELS[who]} 来做。", {"hands": who})
        self._direct(run, turn, who)
        return True

    def _auto(self, run: dict[str, Any], turn: dict[str, Any]) -> None:
        if self._apply_by_word(run, turn):
            return
        if self._skill_hands(run, turn):
            return
        self._host(run, turn)

    def _new_project(self, run: dict[str, Any], turn: dict[str, Any], name: str) -> None:
        """从零做新东西时自动建一个项目文件夹。"""
        safe = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "", name).strip(". ")[:30] or "新项目"
        path, n = self.works / safe, 2
        while path.exists():
            path, n = self.works / f"{safe} {n}", n + 1
        path.mkdir(parents=True)
        gitops.init_repo(path, own=True)
        with self._lock:
            run["workspace"] = turn["created"] = str(path)
        self.config.update({"projects": {str(path): {"at": time.time(), "check": "", "setup": ""}}})

    # —— 协作开发 ——
    def _build(self, run: dict[str, Any], turn: dict[str, Any]) -> None:
        task = self._task(turn)
        if run["tree"]:  # 上次的改动还没处理，接着改
            reply = self._fix(run, turn, "", task)
        else:
            reply = self._first_build(run, turn, task)
        self._review_loop(run, turn, task)
        turn["result"] = f"{reply}\n\n（{VERDICTS[turn['verdict']]}）"

    def _first_build(self, run: dict[str, Any], turn: dict[str, Any], task: str) -> str:
        root = gitops.adopt(Path(run["workspace"]))  # 不是 git 仓库也行，星枢自己替它保管版本记录
        base, tree = gitops.snapshot(root), self.data / "worktrees" / f"{run['id']}-{turn['id']}"
        run.update(root=str(root), base=base, task=task, plan=None, changed=[], builder=None, shadow=bool(gitops.shadow_of(root)))
        gitops.add_worktree(root, tree, base)
        run["tree"] = str(tree)
        cwd, opts, roles = self._cwd(run), turn["options"], self.config.get()["roles"]
        history = self._history(run, run["turns"][:-1])
        lead = [opts["body"]] if opts["chosen"] else []  # 用户点名的排最前，否则按角色顺序

        keep, cut = len(lead), []
        self._gate(run, turn, self._spread([*lead, *roles["build"]], keep))
        if turn["light"] and not opts["chosen"]:
            cut.append("任务简单，写代码用轻量模型，只出一版方案，不侦察。审查仍用强模型；审出严重问题时，返工也换回强模型。")
        simple = turn["light"]
        planners = [b for b in self.config.get()["workflow"]["planners"] if self.gov.level(b)]
        if opts["dual_plan"] and planners and not simple:
            cut.append(f"{'、'.join(LABELS[b] for b in planners)} 额度偏低，只出一版方案，不再两家各写一版。")
        scout = roles["scout"][:1]  # “侦察”空着就是不要这一步
        if opts["use_scout"] and scout and self.gov.level(scout[0]) and not simple:
            cut.append(f"{LABELS[scout[0]]} 额度偏低，跳过侦察，由规划者自己看代码。")
        self._saving(run, cut)

        scouting = ""
        listing = gitops.git(tree, "ls-files").splitlines()
        if opts["use_scout"] and scout and not simple and listing and not self.gov.level(scout[0]):  # 空项目没什么可侦察的
            step = self._step(run, "scout", "侦察")
            res = self._ask(run, step, "scout", roles["scout"], prompts.with_history(prompts.scout(task, "\n".join(listing[:300])), history), cwd)
            gitops.restore(tree, base)
            scouting = res.text if res else ""
            self._end(run, step, "done" if res else "skipped", scouting or "没有可用的侦察员，由规划者自己看代码。")

        feedback: list[str] = []
        notes: list[str] = []
        while True:
            drafts = self._drafts(run, task, scouting, history, cwd) if opts["dual_plan"] and not simple and not planners and not feedback else []
            step = self._step(run, "plan", "合并方案" if drafts else "计划" if not feedback else f"计划（第 {len(feedback) + 1} 版）")
            if drafts:
                prompt, schema = prompts.merge_plan(task, scouting, opts["check"], drafts), prompts.MERGED_SCHEMA
            else:
                prompt, schema = prompts.plan(task, scouting, opts["check"], feedback, run["plan"]), prompts.PLAN_SCHEMA
            res = self._ask(run, step, "plan", self._spread([*lead, *roles["plan"]], keep), prompts.with_history(prompt, history), cwd, schema=schema)
            gitops.restore(tree, base)
            if not res:
                raise Stop("没有可用的规划者。" + self._why(step))
            run["plan"] = res.data
            self._end(run, step, "done", data=res.data)
            if drafts and res.data.get("differences"):  # 有真分歧才值得问顾问
                advice = self._advise(run, "顾问 · 定方案", prompts.advise_plan(task, res.data))
                notes += [f"顾问的意见：{advice}"] if advice else []
            if not opts["approve_plan"]:
                break
            with self._lock:
                run["status"] = turn["status"] = "waiting_plan"
            self._touch(run)
            action, note = self._decide[run["id"]].get()
            if self._cancel[run["id"]].is_set():
                raise Cancelled
            if action == "approve":
                notes += [note] if note else []
                break
            feedback.append(note)

        chain = self._spread([*lead, *roles["build"]], keep)
        self._gate(run, turn, chain)
        step, site = self._step(run, "build", "动手"), self._live(run)
        prompt = prompts.with_history(prompts.build(task, run["plan"], notes, opts["check"], site), history)
        res = self._ask(run, step, "build", chain, prompt, cwd, write=True, browser="local" if site else False)
        if not res:
            raise Stop("没有可用的主笔。" + self._why(step))
        self._commit(run, turn, step, res)
        return res.text

    def _drafts(self, run: dict[str, Any], task: str, scouting: str, history: str, cwd: Path) -> list[tuple[str, dict]]:
        """几家同时各写一版方案。凑不够两版就返回空，走普通的单人计划。"""
        opts = run["turns"][-1]["options"]
        names = [b for b in dict.fromkeys([*([opts["body"]] if opts["chosen"] else []), *self.config.get()["workflow"]["planners"]]) if not self.gov.blocked(b)][:2]
        if len(names) < 2:
            return []
        prompt = prompts.with_history(prompts.plan(task, scouting, opts["check"], [], None), history)
        tags = random.sample("甲乙", 2)  # 随机编号，合并的人看不出哪版是自己写的

        def one(item: tuple[str, str]) -> tuple[str, dict] | None:
            tag, name = item
            step = self._step(run, "draft", f"方案{tag}")
            res = self._ask(run, step, "plan", [name], prompt, cwd, schema=prompts.PLAN_SCHEMA)
            self._end(run, step, "done" if res else "skipped", "" if res else "这一版没写成。", res.data if res else None)
            return (tag, res.data) if res else None

        with ThreadPoolExecutor(max_workers=2) as pool:
            got = [d for d in pool.map(one, zip(tags, names)) if d]
        return sorted(got, key=lambda d: "甲乙".index(d[0])) if len(got) == 2 else []

    def _commit(self, run: dict[str, Any], turn: dict[str, Any], step: dict[str, Any], res: Result) -> None:
        tree = Path(run["tree"])
        gitops.commit_all(tree, f"tribody: {step['title']}")
        with self._lock:
            run["builder"] = turn["lead"] = step["body"]
            for old in run["turns"][:-1]:  # 同一份副本接着改，只在最新一轮显示改动
                if not old["outcome"]:
                    old["changed"] = []
            run["changed"] = turn["changed"] = gitops.diff_files(tree, run["base"])
            if res.session:
                run["sessions"][step["body"]] = {"id": res.session, "cwd": str(self._cwd(run)), "turn": turn["id"]}
        self._end(run, step, "done", res.text)

    def _fix(self, run: dict[str, Any], turn: dict[str, Any], problems: str, feedback: str = "", taker: str = "") -> str:
        """taker：返工后还有问题，换这一家来接手（见 _takeover）。它排在最前面；它也做不了时，照旧按顺位往下找。"""
        chain = [*([taker] if taker else []), *([run["builder"]] if run["builder"] else []), *self.config.get()["roles"]["build"]]
        self._gate(run, turn, chain)
        step, site = self._step(run, "build", "接手返工" if taker else "返工" if problems else "继续改"), self._live(run)
        res = self._ask(run, step, "build", chain, prompts.fix(run["task"], run["plan"], problems, feedback, site, bool(taker)), self._cwd(run), write=True, resume=True, strong=bool(problems),
                        browser="local" if site else False)
        if not res:
            raise Stop("没有可用的主笔来返工。" + self._why(step))
        self._commit(run, turn, step, res)
        return res.text

    @staticmethod
    def _rank(findings: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """把审查意见排个序：不止一位审查者指到的位置排最前面，其次按严重程度。
        “同一处”认的是同一个文件、行号相差不超过 5 行（没给行号的不算）；指到同一处不等于说的是同一件事，所以只标出来，由主笔自己看。"""
        place = lambda f: (str(f.get("file") or "").replace("\\", "/").lstrip("./").lower(), f.get("line") if isinstance(f.get("line"), int) else 0)
        out = []
        for f in findings:
            file, line = place(f)
            also = sorted({g["by"] for g in findings if g.get("by") != f.get("by") and file and line > 0
                           and place(g)[0] == file and place(g)[1] > 0 and abs(place(g)[1] - line) <= 5})
            out.append({**f, **({"also_by": also} if also else {})})
        order = {"blocker": 0, "major": 1, "minor": 2}
        return sorted(out, key=lambda f: (not f.get("also_by"), order.get(f.get("severity"), 3)))  # sorted 是稳定的，其余保持原来的先后

    def _takeover(self, run: dict[str, Any], turn: dict[str, Any]) -> str:
        """返工后审查还是没过：换写代码顺位里的下一家来接手，用另一家的眼光看剩下的问题。返回接手的人，没人可换就返回空。
        用户点名指定了谁来写的不换；顾问不干这种活；额度到底或者不可用的不找。"""
        cfg = self.config.get()
        if not cfg["workflow"]["takeover"] or turn["options"]["chosen"]:
            return ""
        return next((b for b in cfg["roles"]["build"] if b not in (run["builder"], cfg["workflow"]["advisor"]) and not self.gov.blocked(b) and self.gov.level(b) < 2), "")

    def _review_loop(self, run: dict[str, Any], turn: dict[str, Any], task: str) -> None:
        rounds, history, attempt, took = self.config.get()["workflow"]["max_rounds"], "", 0, False
        while True:
            if not run["changed"]:
                turn["verdict"] = "empty"
                return
            checks = self._run_checks(run, turn)
            reviews = self._panel(run, task, checks, history, attempt, 0 < attempt >= rounds, self._shots(run, turn))
            findings = self._rank([{**f, "by": r["body"]} for r in reviews for f in r["data"].get("findings", [])])
            serious = [f for f in findings if f.get("severity") in SERIOUS]
            failed = checks is not None and not checks["ok"]
            if not serious and not failed:
                independent = any(r["body"] != run["builder"] for r in reviews)
                turn["verdict"] = "unreviewed" if not reviews else "pass" if independent else "same_vendor"
                return
            # 该返工的轮数用完了：交给用户之前，先换一家接手再改一次（一轮任务里只换这一次）。没人可换，或者已经换过，就交给用户。
            taker = self._takeover(run, turn) if attempt >= rounds and not took and rounds > 0 else ""
            if attempt >= rounds and not taker:
                turn["verdict"], turn["open"] = "open_issues", serious
                if serious and history:
                    self._advise(run, "顾问 · 断争议", prompts.advise_dispute(task, serious, history.rsplit("主笔回应：", 1)[-1]))
                return
            problems = f"检查命令没通过（{checks['why']}）：\n{checks['output']}\n\n" if failed else ""
            if findings:
                problems += "审查意见：\n" + json.dumps(findings, ensure_ascii=False, indent=1)
            took = took or bool(taker)
            history = f"{problems}\n\n主笔回应：\n{self._fix(run, turn, problems, taker=taker)}"
            attempt += 1

    def _advise(self, run: dict[str, Any], title: str, prompt: str) -> str:
        """请教顾问。没设顾问就跳过；次数用完或没额度时说明一声，照常往下走。"""
        who = self.config.get()["workflow"]["advisor"]
        if not who:
            return ""
        empty = self.data / "scratch" / "advise"  # 空文件夹：顾问只看简报，不翻项目
        empty.mkdir(parents=True, exist_ok=True)
        step = self._step(run, "advise", title)
        res = self._ask(run, step, "advise", [who], prompt, empty, schema=prompts.ADVICE_SCHEMA)
        text = "" if not res else "\n\n".join(f"**{k}**：{res.data[f]}" for k, f in (("怎么选", "choice"), ("依据", "reason"), ("留意", "risk"), ("下一步", "next")) if res.data.get(f))
        self._end(run, step, "done" if res else "skipped", text or "这次没请教成，按原方案继续。", res.data if res else None)
        return text

    def _shots(self, run: dict[str, Any], turn: dict[str, Any]) -> list[dict[str, str]]:
        """改动涉及网页时截图。截不了不影响审查，只说明原因。"""
        if not self.shoot or not self.config.get()["workflow"]["screenshots"]:
            return []
        folder = self.data / "uploads" / f"shots-{run['id']}-{turn['id']}-{sum(s['role'] == 'shot' for s in turn['steps'])}"
        page = self.shoot(run["id"], [f["file"] for f in run["changed"]])
        if not page:
            return []
        step = self._step(run, "shot", "截图")
        shots, why = page(folder, self._cancel[run["id"]])
        if self._cancel[run["id"]].is_set():
            raise Cancelled
        self._end(run, step, "done" if shots else "skipped", why, {"shots": shots})
        return shots

    def _run_checks(self, run: dict[str, Any], turn: dict[str, Any]) -> dict[str, Any] | None:
        """运行用户自己填写的命令。模型提出的命令不会自动执行。"""
        opts, tree = turn["options"], Path(run["tree"])
        if not opts["check"]:
            return None
        commit = gitops.head(tree)
        first = not any(s["role"] == "check" for s in turn["steps"])
        step = self._step(run, "check", "检查")
        limit = self.config.get()["workflow"]["check_timeout_s"]
        env = make("claude", self.config.get()).env()
        output: list[str] = []
        ok, why = True, "通过"
        for label, command in (("准备", opts["setup"] if first else ""), ("检查", opts["check"])):
            if not command:
                continue
            output.append(f"$ {command}")

            def on_line(line: str) -> None:
                output.append(line)
                with self._lock:
                    step["log"] = [["tool", x] for x in output[-12:]]
                self._touch(run, force=False)

            res = run_stream(command, self._cwd(run), "", on_line, env, self._cancel[run["id"]], limit, limit, shell=True, merge_stderr=True)
            if res.ended == "cancelled":
                raise Cancelled
            if res.ended != "exit" or res.code != 0:
                ok, why = False, f"{label}命令" + (f"退出码 {res.code}" if res.ended == "exit" else "超时")
                break
        gitops.restore(tree, commit)  # 检查产生的文件不算进改动
        text = "\n".join(output)[-TAIL:]
        self._end(run, step, "done" if ok else "failed", text, {"ok": ok, "why": why})
        return {"ok": ok, "why": why, "output": text}

    def _panel(self, run: dict[str, Any], task: str, checks: dict | None, history: str, attempt: int, final: bool,
               shots: list[dict[str, str]]) -> list[dict[str, Any]]:
        cfg, tree = self.config.get(), Path(run["tree"])
        commit = gitops.head(tree)
        diff, result = gitops.diff_text(tree, run["base"]), f"{checks['why']}\n{checks['output'][-2000:]}" if checks else ""
        panel = list(dict.fromkeys(cfg["workflow"]["review_panel"]))
        place = {b: i for i, b in enumerate(panel)}  # 审查席上第几位：检查重点跟着席位走，有人这次歇着也不改别人的重点
        writer = run["builder"]
        # 审查不能没有，但额度偏低的那席先歇着；都偏低就只留额度最多的一席。
        able = [b for b in panel if b != writer and not self.gov.blocked(b)]
        fit = [b for b in able if not self.gov.level(b)] or self._spread(able)[:1]
        rest = [b for b in panel if self.gov.level(b) and b not in fit]
        if rest and fit:
            self._saving(run, [f"{'、'.join(LABELS[b] for b in rest)} 额度偏低，这次由 {'、'.join(LABELS[b] for b in fit)} 审查。"])
            panel = fit
        viewer = next((b for b in panel if MEMBERS[b].eyes), next(iter(panel), ""))  # 看图的那一席：席上有擅长看图的就归它，没有就第一席
        live = self._live(run, [f["file"] for f in run["changed"]])
        others = sorted((b for b in cfg["roles"]["review"] if b not in panel), key=lambda b: b == writer)

        def one(seat: str) -> dict[str, Any] | None:
            # 每一席有固定的检查重点；坐席的人缺席或正好是主笔，就换名单外的人按同样的重点审。
            title, focus = prompts.focus(place[seat])
            name = f"最后审查 · {title.removesuffix('审查')}" if final else title + (f"（第 {attempt + 1} 轮）" if attempt else "")
            step = self._step(run, "review", name)
            seen = shots if seat == viewer else None
            page = live  # 每一席各开各的一页，都可以实际操作
            chain = [*others, seat] if seat == writer else [seat, *others]
            res = self._ask(run, step, "review", chain, prompts.review(task, run["plan"], diff, result, history, focus, final, seen, page),
                            self._cwd(run), schema=prompts.REVIEW_SCHEMA, shots=seen, browser="local" if page else False, mine=True)
            if not res:
                self._end(run, step, "skipped", "这一席没有人能审。")
                return None
            self._end(run, step, "done", str(res.data.get("summary", "")), res.data)
            return step

        with ThreadPoolExecutor(max_workers=max(1, len(panel))) as pool:
            done = [s for s in pool.map(one, panel) if s]
        gitops.restore(tree, commit)
        return done

    # —— 审查、讨论与直答 ——
    def _guard_tree(self, run: dict[str, Any]) -> None:
        """只读的一轮若看的是副本，结束后确保副本没被动过。"""
        if run["tree"]:
            gitops.restore(Path(run["tree"]), gitops.head(Path(run["tree"])))

    def _look(self, run: dict[str, Any]) -> tuple[bool | str, str]:
        """只读的步骤给不给看网页：（给 _ask 的开关，提示词里的说明）。每一家都能自己打开内置浏览器，各用各的一页。
        开了“操作内置浏览器”就什么网站都能去（照旧先问用户），没开就只看本机的项目预览页。"""
        site, roam = self._live(run), self.config.get()["browser"]["control"]
        return True if roam else "local!" if site else False, prompts.look(site, roam)

    def _ask_seats(self, run: dict[str, Any], names: list[str], title: str, prompt: str) -> list[tuple[str, str]]:
        """几家同时各答各的，互相看不到。返回（谁，说了什么）。"""
        cwd, (look, _) = self._cwd(run), self._look(run)

        def one(name: str) -> tuple[str, str] | None:
            step = self._step(run, "answer", title)
            res = self._ask(run, step, "answer", [name], prompt, cwd, browser=look, mine=True)
            self._end(run, step, "done" if res else "skipped", res.text if res else "这一席缺席。")
            return (name, res.text) if res else None

        with ThreadPoolExecutor(max_workers=max(1, len(names))) as pool:
            got = [a for a in pool.map(one, names) if a]
        self._guard_tree(run)
        return got

    def _posed(self, run: dict[str, Any], turn: dict[str, Any], prompt: str) -> str:
        """主持人交过来的，不带之前的对话：里面往往有主持人自己的看法，带上就谈不上独立，要紧的内容由主持人写进任务说明。
        没有任务说明的（用户自己点名）照旧带上之前的对话，不然各家不知道在说什么。"""
        return prompt if (turn.get("brief") or "").strip() else prompts.with_history(prompt, self._history(run, run["turns"][:-1]))

    def _each(self, run: dict[str, Any], turn: dict[str, Any], names: list[str]) -> None:
        """用户点了几家：要的是这几家各自的话，各答各的，不综合。"""
        names = [b for b in dict.fromkeys(names) if b in LABELS]
        seats = [b for b in names if not self.gov.blocked(b)]
        if len([b for b in seats if self.gov.level(b) < 2]) < 2:
            self._gate(run, turn, self._spread(seats)[::-1])
        got = self._ask_seats(run, names, "回答", self._posed(run, turn, prompts.answer(self._task(turn), bool(run["workspace"]), self._look(run)[1])))
        if not got:
            raise Stop("被点名的几家现在都用不了。")
        turn["sources"] = {str(i + 1): name for i, (name, _) in enumerate(got)}
        turn.update(result="\n\n".join(f"{LABELS[name]}：\n{text}" for name, text in got), lead=got[0][0])

    def _judge(self, run: dict[str, Any], turn: dict[str, Any], hosts: list[str] | None = None) -> None:
        """审查一个现成的东西行不行：分工图里“审查”那几家各自独立看，再匿名交给“综合”下结论（过、有条件过、不过）。
        “审查”里能用的不够两家时，按审查的替补顺序补；“综合”空着由主持人兼任。"""
        flow = self.config.get()
        advisor = flow["workflow"]["advisor"]  # 顾问的额度金贵，不占审查席
        spare = [b for b in [*flow["roles"]["review"], *LABELS] if flow["bodies"][b]["enabled"] and b != advisor and not self.gov.blocked(b)]
        pool = [b for b in dict.fromkeys(flow["workflow"]["review_panel"]) if b != advisor]
        for name in spare:
            if len([b for b in pool if not self.gov.blocked(b)]) >= 2:
                break
            if name not in pool:
                pool.append(name)
        seats = [b for b in pool if not self.gov.blocked(b)]
        fit = [b for b in seats if self.gov.level(b) < 2]
        if len(fit) >= 2:  # 够两家就行，快到底的歇着
            self._saving(run, [f"{'、'.join(LABELS[b] for b in seats if b not in fit)} 快到底了，这次不参加审查。"] if len(fit) < len(seats) else [])
        else:
            self._gate(run, turn, self._spread(seats)[::-1])
            fit = seats
        question = self._task(turn)
        got = self._ask_seats(run, fit + [b for b in pool if b not in seats], "审查",  # 该到而用不了的也列出来，说明为什么缺席
                              self._posed(run, turn, prompts.judge(question, bool(run["workspace"]), self._look(run)[1])))
        if not got:
            raise Stop("该来审查的几家都用不了。")
        random.shuffle(got)  # 打乱并匿名，下结论的人看不出哪份是自己写的
        tagged = [(TAGS[i] if i < len(TAGS) else str(i + 1), a) for i, a in enumerate(got)]  # 来几家编几个号，一家都不能漏
        turn["sources"] = {tag: name for tag, (name, _) in tagged}
        if len(got) == 1:
            turn.update(verdict="alone", result=got[0][1], lead=got[0][0])
            return
        step = self._step(run, "synth", "综合")
        res = self._ask(run, step, "synth", [*self._spread(self._synths()), *(hosts or [])], prompts.verdict(question, [(tag, text) for tag, (_, text) in tagged]), self._cwd(run))
        if not res:
            raise Stop("没有人能下结论，各自的意见仍可查看。" + self._why(step))
        self._end(run, step, "done", res.text)
        turn.update(result=res.text, lead=step["body"])

    def _talkers(self, run: dict[str, Any], turn: dict[str, Any]) -> tuple[list[str], list[str]]:
        """讨论谁参加，按分工图来：“出方案”的提，“审查”的挑；顾问不发言，只在谈不拢时出主意。返回（提的，挑的）。"""
        flow = self.config.get()
        advisor, roles = flow["workflow"]["advisor"], flow["roles"]
        cast = [b for b in LABELS if flow["bodies"][b]["enabled"] and b != advisor and not self.gov.blocked(b)]
        makers = [b for b in dict.fromkeys(flow["workflow"]["planners"]) if b in cast] or [b for b in [*roles["plan"], *roles["build"], *cast] if b in cast][:1]
        critics = [b for b in dict.fromkeys(flow["workflow"]["review_panel"]) if b in cast and b not in makers]
        if len(makers) + len(critics) < 2:  # 至少要有两方才谈得起来
            critics += [b for b in dict.fromkeys([*roles["review"], *cast]) if b in cast and b not in makers][:1]
        seats = [*makers, *critics]
        fit = [b for b in seats if self.gov.level(b) < 2]
        if 2 <= len(fit) < len(seats):  # 够两方就能谈，快到底的歇着
            self._saving(run, [f"{'、'.join(LABELS[b] for b in seats if b not in fit)} 快到底了，这次不参加讨论。"])
            makers, critics = [b for b in makers if b in fit], [b for b in critics if b in fit]
            if not makers:
                makers, critics = critics[:1], critics[1:]
        elif len(fit) < 2:
            self._gate(run, turn, self._spread(seats)[::-1])
        return makers, critics

    def _talk(self, run: dict[str, Any], turn: dict[str, Any], hosts: list[str] | None = None) -> None:
        """讨论：侦察先读一遍写成共用简报，提方案的各提一版，挑毛病的看着这些方案挑；有分歧才回应一轮，还谈不拢就问顾问；最后由“综合”收尾。
        和审查不同：大家互相看得到，各说各职责内的，不是每人写一整套。"""
        makers, critics = self._talkers(run, turn)
        if not makers:
            raise Stop("现在没有能参加讨论的模型。")
        flow, cwd, opts = self.config.get(), self._cwd(run), turn["options"]
        turn["talk"] = {"makers": makers, "critics": critics}
        self._touch(run)
        topic = self._task(turn)
        if not (turn.get("brief") or "").strip():  # 不是主持人交过来的，没有人替他们把前情写清楚
            topic = prompts.with_history(topic, self._history(run, run["turns"][:-1]))
        look, tip = self._look(run)

        brief = ""
        if flow["roles"]["scout"] and opts["use_scout"] and run["workspace"]:
            step = self._step(run, "scout", "共用简报")
            res = self._ask(run, step, "scout", self._spread(flow["roles"]["scout"]), prompts.talk_brief(topic), cwd)
            brief = res.text if res else ""
            self._end(run, step, "done" if res else "skipped", brief or "没有人能写简报，各家自己看材料。")

        said: list[tuple[str, str]] = []  # （谁 · 干什么，说了什么），后面的人都看得到
        spoke: list[tuple[str, str]] = []

        def ask_all(who: list[str], title: str, prompt: Any, schema: dict | None = None, extra: str = "") -> list[tuple[str, Any]]:
            """几家同时说。extra 是结构化回答里要另外列出来的那一栏。"""
            def one(name: str) -> tuple[str, Any] | None:
                step = self._step(run, "answer", title)
                res = self._ask(run, step, "answer", [name], prompt(name), cwd, schema=schema, browser=look, mine=True)
                if not res:
                    self._end(run, step, "skipped", "这次没说上话。")
                    return None
                # 每条写上是谁说的：别人看的时候分得清，话里有“我”也知道指谁。只留最要紧的几条，不然越谈越细
                points = [f"{LABELS[name]}：{str(x).strip()}" for x in (res.data or {}).get(extra) or [] if str(x).strip()][:prompts.MAX_POINTS] if schema else []
                text = str(res.data.get("say") or "") if schema else res.text
                shown = text + ("\n\n" + ("**要回应的分歧**" if extra == "disputes" else "**仍然谈不拢**") + "\n" + "\n".join(f"- {p}" for p in points) if points else "")
                self._end(run, step, "done", shown, {extra: points} if schema else None)
                return name, shown, points

            with ThreadPoolExecutor(max_workers=max(1, len(who))) as pool:
                got = [x for x in pool.map(one, who) if x]
            self._guard_tree(run)
            said.extend((f"{LABELS[name]} · {title}", shown) for name, shown, _ in got)
            spoke.extend((name, shown) for name, shown, _ in got)
            return [(name, points) for name, _, points in got]

        proposed = [name for name, _ in ask_all(makers, "提方案", lambda _: prompts.talk_propose(topic, brief, tip))]
        if not proposed and critics:  # 提方案的都没说上话：让挑毛病的里面来一家提
            makers, critics = critics[:1], critics[1:]
            proposed = [name for name, _ in ask_all(makers, "提方案", lambda _: prompts.talk_propose(topic, brief, tip))]
        table = list(said)  # 先定下来：同一轮里的几家看到的是同一份
        disputes = [p for _, points in ask_all(critics, "挑毛病", lambda _: prompts.talk_critic(topic, brief, table, tip), prompts.CRITIC_SCHEMA, "disputes") for p in points] if proposed and critics else []
        if len(proposed) > 1 and not critics:  # 没有专门挑毛病的，就让提方案的互相挑
            disputes = ["几个方案之间有冲突的地方：对照别人的方案，说明你坚持哪些、改哪些。"]
        still: list[str] = []
        if disputes:
            table = list(said)
            still = [p for _, points in ask_all(proposed, "回应", lambda name: prompts.talk_reply(topic, brief, table, LABELS[name], disputes), prompts.REPLY_SCHEMA, "still") for p in points]
        if not spoke:
            raise Stop("该参加讨论的几家都没说上话。")
        if len({name for name, _ in spoke}) == 1:
            turn.update(verdict="alone", result=spoke[-1][1], lead=spoke[-1][0])
            return
        advice = self._advise(run, "顾问 · 断分歧", prompts.advise_talk(topic, still, said[-len(proposed):])) if still else ""
        step = self._step(run, "synth", "综合")
        res = self._ask(run, step, "synth", [*self._spread(self._synths()), *(hosts or [])], prompts.talk_close(topic, brief, said, advice), cwd)
        if not res:
            raise Stop("没有人能收尾，各家的发言仍可查看。" + self._why(step))
        self._end(run, step, "done", res.text)
        turn.update(result=res.text, lead=step["body"])

    def _solo(self, run: dict[str, Any], turn: dict[str, Any]) -> None:
        step = self._step(run, "answer", "回答")
        question, flow = self._task(turn), self.config.get()
        # 用户点名的就只问那家；自动选的人不在，就换别家。没点名的直答归主持人那几家。
        chain = [turn["options"]["body"]] if turn["options"]["chosen"] else self._spread([b for b in flow["roles"]["host"] if b != flow["workflow"]["advisor"]])
        res = self._ask(run, step, "answer", chain, prompts.answer(question, bool(run["workspace"])), self._cwd(run), resume=True)
        self._guard_tree(run)
        if not res:
            raise Stop("没能得到回答。" + self._why(step))
        self._end(run, step, "done", res.text)
        turn.update(result=res.text, lead=step["body"])

    def _browse(self, run: dict[str, Any], turn: dict[str, Any], who: str | None = None) -> None:
        """替用户在右侧栏的网页上动手。只给读文件和操作浏览器的工具，不能写文件、不能跑命令。who：用户点名的那一家，是它就只找它。"""
        step = self._step(run, "browse", "操作浏览器")
        question = self._task(turn)
        flow = self.config.get()
        # 顾问不干这种一步一步的活；用户点名了谁就只找谁。
        chain = [who] if who else [turn["options"]["body"]] if turn["options"]["chosen"] else self._spread([b for b in flow["roles"]["browse"] if b != flow["workflow"]["advisor"]])
        res = self._ask(run, step, "browse", chain, prompts.browse(question), self._cwd(run), resume=True, browser=True)
        self._guard_tree(run)
        if not res:
            raise Stop("没有人能来操作浏览器。" + self._why(step))
        self._end(run, step, "done", res.text)
        turn.update(result=res.text, lead=step["body"])

    # —— 其他 ——
    def test_body(self, name: str) -> dict[str, Any]:
        """真的发一句最短的话，确认能用。会消耗一点点额度。"""
        folder = self.data / "scratch" / "test"
        folder.mkdir(parents=True, exist_ok=True)
        self.gov.begin(name)
        res = Result(False, status="error", error="未完成")
        try:
            res = self._member(name, self.config.get()).run("[TRIBODY:ping]\n只回复两个字母：OK", folder, write=False, light=True,
                                                    cancel=threading.Event(), progress=lambda *_: None, total_timeout=180, scratch=self.data / "tmp")
        finally:
            self.gov.end(name, "test", "", res)
        return {"ok": res.ok, "text": res.text[:200], "error": res.error[:600], "seconds": round(res.seconds, 1)}

    def shutdown(self) -> None:
        self._quit.set()
        self.plugins.shutdown()
        if self._tools_out:  # 在 agy 里登记过工具服务，走之前撤掉
            for name in LABELS:
                body = make(name, self.config.get())
                if hasattr(body, "forget_tools"):
                    body.forget_tools()
                    break
        with self._lock:
            for event in self._cancel.values():
                event.set()
            for box in self._decide.values():
                box.put(("cancel", ""))
        deadline = time.time() + 12
        while time.time() < deadline and any(r["status"] in LIVE for r in self._runs.values()):
            time.sleep(0.1)
        shutil.rmtree(self.data / "tmp", ignore_errors=True)
