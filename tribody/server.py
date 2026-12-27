"""本机 HTTP 服务。只监听 127.0.0.1，并校验 Host 和页面令牌，防止别的网页冒充界面下指令。"""

from __future__ import annotations

import json
import mimetypes
import re
import secrets
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, unquote, urlsplit

from . import __version__, desktop, gitops, load, models, preview, shots
from .bodies import IMAGES, make
from .browser import Refused
from .config import BODIES, FROZEN, ROOT, Config, templates
from .engine import LIVE, Engine, Stop
from .governor import Governor
from .update import Updater
from .members import MEMBERS
from .setup import Setup, refresh_path
from .store import Store
from .viewer import CannotShow, inside, tree

WEB = ROOT / "web"
MAX_BODY = 2_000_000
MAX_UPLOAD = 100_000_000
UPLOADS = ("/api/upload", "/api/library-upload")
CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://*.localhost:*; media-src 'self' blob: http://*.localhost:*; frame-src http: https:; frame-ancestors 'none'; base-uri 'none'"


class App:
    def __init__(self, data: Path, demo: bool = False, overrides: dict | None = None):
        self.demo, self.edition = demo, ""
        self.store = Store(data / "tribody.db")
        self.config = Config(data / "config.json", overrides)
        # 上次走的是哪种策略，这次启动先照旧，等检测完再定；用户在设置里指定了的，直接照指定的来。
        choice = self.config.get()["workflow"]["claude_from"]
        self.config.advise(choice == "agy" or (choice == "auto" and bool(self.store.kv_get("advising"))))
        self.gov = Governor(self.config, self.store)
        self.engine = Engine(self.config, self.store, self.gov, data)
        self.preview = preview.Preview(self._folder)
        self.engine.shoot = self._shooter
        self.engine.site = self._site
        self.setup = Setup(self.config, self.gov, self.detect, self.store.bump, demo)
        self.updater = Updater(self.config, self.store.bump, data / "updates", FROZEN and not demo)
        self.closing = False  # 要装新版了，让后台尽快退出
        self.token = secrets.token_urlsafe(24)
        self._seen = time.monotonic()

    def _folder(self, run_id: str) -> Path:
        """改动还没处理时看副本，否则看项目本身。"""
        run = self.engine.get(run_id)
        return self.engine._cwd(run)

    def _shooter(self, run_id: str, changed: list[str]) -> Any:
        """没有该看的网页就返回 None；否则返回一个真正去截图的函数。"""
        folder = self._folder(run_id)
        page = shots.choose(changed, preview.pages(folder))
        if not page:
            return None

        def go(dest: Path, cancel: threading.Event) -> tuple[list[dict[str, str]], str]:
            if shots.needs_build((folder / page).read_text(encoding="utf-8", errors="replace")):
                return [], f"{page} 要靠开发服务器编译才能显示，没有截图。"
            env = make("claude", self.config.get()).env()
            got = shots.take(self.preview.origin(run_id), page, dest, env, cancel)
            return got, page if got else "没截到图，审查者只看代码。"

        return go

    def _site(self, run_id: str, changed: list[str] | None = None) -> str:
        """这个对话的项目在预览服务上的地址，给模型去内置浏览器里实际打开用。
        不给 changed：项目里已经有网页就返回根地址。给了 changed：返回这次改动该看的那一页；没有该看的，或者要靠开发服务器编译才能显示，返回空。"""
        folder = self._folder(run_id)
        pages = preview.pages(folder)
        if changed is None:
            return self.preview.origin(run_id) if pages else ""
        page = shots.choose(changed, pages)
        if not page or shots.needs_build((folder / page).read_text(encoding="utf-8", errors="replace")):
            return ""
        return f"{self.preview.origin(run_id)}/{quote(page)}"

    def image(self, path: str) -> tuple[bytes, str]:
        """界面显示截图和附件用；只给上传目录里的图片。"""
        roots, file = [(self.engine.data / d).resolve() for d in ("uploads", "library")], Path(path).resolve()
        if not any(file.is_relative_to(r) for r in roots) or file.suffix.lower() not in IMAGES or not file.is_file():
            raise KeyError
        return file.read_bytes(), mimetypes.guess_type(file.name)[0] or "image/png"

    def _root(self, scope: str) -> Path:
        """scope：run:<对话>、dir:<文件夹>，或 file（附件和资料库）。"""
        kind, _, value = scope.partition(":")
        if kind == "run":
            if not self.engine.get(value)["workspace"]:
                raise CannotShow("这个对话没有选文件夹")
            return self._folder(value)
        if kind == "dir" and Path(value).is_absolute() and Path(value).is_dir():
            return Path(value)
        raise CannotShow("文件夹不存在")

    def _find(self, scope: str, path: str) -> tuple[Path, Path]:
        """返回 (文件, 它所属的根)。"""
        if scope == "file":
            file = Path(path).resolve()
            for name in ("uploads", "library"):
                if file.is_relative_to((self.engine.data / name).resolve()):
                    return file, file.parent
            raise CannotShow("只能看附件和资料库里的文件")
        root = self._root(scope)
        # 模型给的常是副本里的完整路径，副本清理后换成项目里的同一个文件。
        trimmed = re.sub(r"^(?:file:/*)?.*?[\\/]worktrees[\\/][^\\/]+[\\/]", "", path) if "worktrees" in path else re.sub(r"^file:/*", "", path)
        return inside(root, trimmed), root.resolve()

    def view(self, scope: str, path: str, how: str, dark: bool) -> dict[str, Any]:
        file, root = self._find(scope, path)
        got = self.engine.viewer.show(file, root, how, dark)
        if "file" in got:
            got["url"] = self.preview.file_url(got.pop("file"), file.parent)
        return {**got, "path": file.relative_to(root).as_posix()}

    def pages(self, run_id: str) -> dict[str, Any]:
        run = self.engine.get(run_id)
        if not run["workspace"]:
            return {"origin": "", "pages": [], "copy": False}
        found = preview.pages(self._folder(run_id))
        changed = [f["file"] for t in run["turns"] for f in t["changed"]]
        found.sort(key=lambda p: not any(c == p or c.endswith("/" + p) for c in changed))  # 刚改过的排最前
        return {"origin": self.preview.origin(run_id), "pages": found, "copy": bool(run["tree"])}

    def busy(self) -> bool:
        return any(r["status"] == "running" for r in self.engine.summaries())

    def in_use(self) -> bool:
        """界面每 20 秒内必来取一次数据；45 秒没来就当窗口已经关了。"""
        return not self.closing and time.monotonic() - self._seen < 45 or self.busy()

    def state(self) -> dict[str, Any]:
        everyone = self.gov.view()
        # bodies：在班的成员，界面上数“几家齐全、缺谁”看的是它。可选的成员没启用时不算在班，免得没装它的人天天看到“缺一家”。
        # members：登记表里的全部，配置里要靠它把没启用的那几家也列出来，才有地方去启用。
        return {"rev": self.store.rev, "demo": self.demo, "edition": self.edition, "version": __version__, "claude": self.claude_from(),
                "paths": {"data": str(self.engine.data), "works": str(self.engine.works), "works_default": str(self.engine._works)},
                "config": self.config.get(), "bodies": [b for b in everyone if not (b["optional"] and b["state"] == "off")], "members": everyone, "setup": self.setup.view(), "update": self.updater.view(), "runs": self.engine.summaries(),
                "models": self.store.kv_get("models") or {}, "skills": self.engine.skills.all(),
                "browser": {"jobs": self.engine.browser.pending()},  # 等桌面窗口去网页上做的动作
                "plugins": self.engine.plugins.view(), "packs": self.engine.packs.all(), "templates": templates(),
                "deepseek": {"key": self.engine.deepseek.has_key(), "locked": self.engine.deepseek.locked(), "note": self.engine.deepseek.note,
                             "balance": self.engine.deepseek.balance, "balance_at": self.engine.deepseek.balance_at}}

    def claude_from(self) -> dict[str, Any]:
        """Claude 现在用的是哪份额度，为什么。给界面显示用。"""
        choice, (installed, login) = self.config.get()["workflow"]["claude_from"], self.gov.native()
        if choice != "auto":
            why = "你在设置里指定的"
        elif not self.config.advising:
            why = ""
        else:
            why = "这台电脑上没装订阅版的 Claude" if installed is False else "订阅版的 Claude 没登录" if login is False else ""
        return {"advising": self.config.advising, "choice": choice, "why": why, "installed": installed, "login": login}

    def strategy(self) -> bool:
        """定下 Claude 用哪份额度，也就定下走哪种策略：订阅的走常规策略，借 Gemini 自带的那份走顾问策略。返回是不是换了。
        自动时：订阅的能用（装了，没被明确查出没登录）就用订阅的；不能用而 Gemini 能用，就借 Gemini 的；都不能用，按常规策略走，Claude 算缺席。
        订阅额度临时用完不算“不能用”，那种情况照常按顺位换人。有对话正在进行时不换，等下次检测。"""
        choice, (installed, login), (agy, agy_login) = self.config.get()["workflow"]["claude_from"], self.gov.native(), self.gov.facts("gemini")
        if choice == "auto":
            if installed is None:
                return False  # 还没检测过，先照旧
            want = not (installed and login is not False) and agy is True and agy_login is not False
        else:
            want = choice == "agy"
        if want == self.config.advising or any(r["status"] in LIVE for r in self.engine.summaries()):
            return False
        self.config.advise(want)
        self.store.kv_set("advising", want)
        self.gov.forget("claude")
        self.engine.forget_sessions("claude")
        return True

    def detect(self) -> None:
        refresh_path()
        self.gov.detect()
        if self.strategy():
            self.gov.detect()  # Claude 换了来路，重新看它
        self.engine.deepseek.read_balance()
        self.store.kv_set("models", models.catalog(self.config.get()))
        self.store.bump()

    def refresh_quota(self, older_than: float) -> None:
        """更新剩余额度和余额。都在后台做，界面收到变化会自己刷新。"""
        for name in BODIES:
            self.gov.refresh(name, older_than)

        def balance() -> None:
            if self.engine.deepseek.read_balance(older_than):
                self.store.bump()

        threading.Thread(target=balance, daemon=True).start()

    def keep_fresh(self) -> None:
        """界面开着时每 5 分钟更新一次；没人看就不查。"""
        while True:
            time.sleep(300)
            self.updater.tick()
            if self.in_use():
                self.refresh_quota(240)

    def exam(self) -> dict[str, Any]:
        if not self.engine.deepseek.has_key():
            raise Stop("先填 DeepSeek 的 API key")
        got = self.engine.deepseek.exam()
        for row in got["rows"]:
            self.store.add_call("deepseek", "exam", "", row["status"], row["seconds"], row["tokens_in"], row["tokens_out"])
        passed = got["right"] == got["total"]
        self.config.update({"workflow": {"router": "deepseek" if passed else "claude"}})
        self.store.bump()
        return {**got, "enabled": passed}

    def usage(self) -> dict[str, Any]:
        self.refresh_quota(60)  # 打开用量页时顺便更新
        now = time.time()
        return {"bodies": {b: {"h5": self.store.usage(b, now - 5 * 3600), "d7": self.store.usage(b, now - 7 * 86400)} for b in BODIES},
                "days": self.store.daily(now - 14 * 86400), "ratings": self.engine.ratings(),
                "live": self.engine.live(), "log": self.store.recent_calls(300),
                "deepseek": {"h5": self.store.usage("deepseek", now - 5 * 3600), "d7": self.store.usage("deepseek", now - 7 * 86400)}}

    def get(self, path: list[str], query: dict[str, str]) -> Any:
        if path == ["state"]:
            return self.state()
        if path == ["changes"]:
            self._seen = time.monotonic()
            since = int(query.get("since", 0))
            self.store.wait(since, 20)
            return self.state()
        if len(path) == 2 and path[0] == "runs":
            return self.engine.get(path[1])
        if len(path) == 3 and path[0] == "runs" and path[2] == "diff":
            return {"diff": self.engine.diff(path[1], query.get("turn", ""))}
        if len(path) == 3 and path[0] == "runs" and path[2] == "export":
            return {"text": self.engine.export(path[1])}
        if len(path) == 3 and path[0] == "runs" and path[2] == "preview":
            return self.pages(path[1])
        if path == ["tree"]:
            root = self._root(query.get("scope", ""))
            return {"root": str(root), "items": tree(root, query.get("path", ""))}
        if path == ["view"]:
            return self.view(query.get("scope", ""), query.get("path", ""), query.get("how", "auto"), query.get("dark") == "1")
        if path == ["search"]:
            return self.engine.search(query.get("q", ""))
        if path == ["library"]:
            return {"docs": self.engine.docs.all(), "items": self.engine.outputs()}
        if path == ["usage"]:
            return self.usage()
        if path == ["load"]:  # 本程序此刻占了多少 CPU 和内存（后台和它拉起来的进程；界面那几个进程由桌面外壳自己报）
            return load.sample()
        raise KeyError

    def post(self, path: list[str], body: dict[str, Any]) -> Any:
        eng = self.engine
        if path == ["runs"]:
            return eng.create(str(body.get("mode", "")), str(body.get("text", "")), str(body.get("workspace") or ""),
                              body.get("options") or {}, body.get("files") or [])
        if len(path) == 3 and path[0] == "runs":
            run_id, action = path[1], path[2]
            if action == "plan":
                eng.decide_plan(run_id, body.get("approve") is True, str(body.get("note") or ""))
            elif action == "send":
                eng.send(run_id, str(body.get("mode", "")), str(body.get("text", "")), body.get("options") or {}, body.get("files") or [])
            elif action == "update":
                eng.update(run_id, body.get("title"), body.get("pinned"), body.get("workspace"))
            elif action == "rate":
                eng.rate(run_id, str(body.get("turn", "")), str(body.get("rating", "")))
            elif action == "unqueue":
                eng.unqueue(run_id, str(body.get("message", "")))
            elif action == "go-on":
                eng.go_on(run_id)
            elif action == "site":
                eng.decide_site(run_id, str(body.get("choice", "")))
            elif action == "fork":
                return eng.fork(run_id)
            elif action == "retract":  # 撤回这条消息和它后面的全部内容，把原话还给输入框
                return eng.retract(run_id, str(body.get("turn", "")))
            elif action == "restore":
                eng.restore(run_id)
            elif action in ("cancel", "apply", "branch", "discard", "delete", "flush"):
                getattr(eng, action)(run_id)
            else:
                raise KeyError
            return {"ok": True}
        if path == ["packs"]:  # 技能包：装、勾选、看说明、更新、删
            packs, name = eng.packs, str(body.get("name", "")).strip()
            if body.get("read") is True:
                return {"text": packs.text(name, str(body.get("skill", "")))}
            added = ""
            if isinstance(body.get("add"), str):
                added = packs.add(body["add"])
            elif body.get("delete") is True:
                packs.remove(name)
            elif body.get("update") is True:
                packs.update(name)
            elif isinstance(body.get("pick"), list):
                packs.pick(name, [str(x) for x in body["pick"]])
            self.store.bump()
            return {**self.state(), "added": added}
        if path == ["plugins"]:
            name = str(body.get("name", "")).strip()
            if not name and isinstance(body.get("line"), str):
                from .plugins import parse
                name = parse(body["line"])["name"]  # 粘贴的 JSON 里自带名字
            if body.get("delete") is True:
                eng.plugins.delete(name)
            elif body.get("test") is True:
                eng.plugins.probe(name)
            else:
                env = body.get("env")
                if env is not None and (not isinstance(env, dict) or not all(isinstance(v, str) for v in env.values())):
                    raise ValueError("环境变量的格式不对")
                eng.plugins.save(name, body.get("line") if isinstance(body.get("line"), str) else None, env,
                                 enabled=body.get("enabled") if isinstance(body.get("enabled"), bool) else None,
                                 build=body.get("build") if isinstance(body.get("build"), bool) else None, ask=body.get("ask") if isinstance(body.get("ask"), str) else None)
            return self.state()
        if path == ["lineups"]:  # 分工方案：存一套（同名覆盖）或删一套。换用哪一套是改分工本身，走下面的 config
            name = str(body.get("name", "")).strip()
            self.config.save_lineup(name, None if body.get("delete") is True else body.get("lineup"))
            self.store.bump()
            return self.state()
        if path == ["config"]:
            body.pop("plugins", None)  # 插件能启动程序，只走上面那个专门的入口
            body.pop("lineups", None)  # 存下的分工方案只走上面那个入口：这里是合并，删不掉东西，页面上的旧副本还会把删掉的带回来
            if any("command" in b for b in (body.get("bodies") or {}).values() if isinstance(b, dict)):
                raise ValueError("不支持修改 command")
            before = self.config.get()["workflow"]["claude_from"]
            self.config.update(body)
            if self.config.get()["workflow"]["claude_from"] != before and self.strategy():  # 换了 Claude 的来路：马上按新的走，再在后台重新检测一遍
                threading.Thread(target=self.detect, daemon=True).start()
            self.store.bump()
            return self.state()
        if path == ["detect"]:
            self.detect()
            return self.state()
        if path == ["deepseek"]:
            if body.get("exam") is True:
                return self.exam()
            if body.get("delete") is True:
                eng.deepseek.delete()
                self.config.update({"workflow": {"router": "claude"}})
            else:
                eng.deepseek.save(str(body.get("key", "")))
                self.refresh_quota(60)
            self.store.bump()
            return self.state()
        if len(path) == 3 and path[0] == "library":
            doc = eng.docs.get(path[1])
            if not doc:
                raise Stop("这份文档已经不在了")
            if path[2] == "delete":
                eng.docs.delete(path[1])
            elif path[2] == "open":
                desktop.open_file(Path(doc["path"]))
            else:
                raise KeyError
            return {"ok": True}
        if path == ["browser", "take"]:  # 桌面窗口：这个动作我来做
            return {"ok": eng.browser.take(str(body.get("id", "")))}
        if path == ["browser", "done"]:
            eng.browser.done(str(body.get("id", "")), body.get("result"))
            return {"ok": True}
        if path == ["notes"]:  # 只给 workspace 是读，带上 text 是改
            workspace = eng.check_workspace(str(body.get("workspace") or ""))
            if not workspace:
                raise Stop("先选项目文件夹")
            if "text" in body:
                eng.notes.write(workspace, str(body["text"]))
            return eng.notes.info(workspace)
        if path == ["skills"]:
            name = str(body.get("name", "")).strip()
            eng.skills.delete(name) if body.get("delete") is True else eng.skills.save(name, str(body.get("text", "")))
            self.store.bump()
            return self.state()
        if len(path) == 3 and path[0] == "bodies" and path[1] in BODIES:
            if path[2] == "test":
                return eng.test_body(path[1])
            if path[2] == "wake":
                self.gov.wake(path[1])
                self.detect()
                return self.state()
        if len(path) == 2 and path[0] == "update":
            if path[1] == "check":
                self.updater.check()
            elif path[1] == "download":
                self.updater.download()
            elif path[1] == "install":
                if self.busy():
                    raise Stop("还有任务在跑，等它做完再更新")
                self.updater.install()
                self.closing = True
            else:
                raise KeyError
            return self.state()
        if len(path) == 3 and path[0] == "setup":
            if path[2] == "cancel":
                self.setup.cancel(path[1])
            elif path[2] == "locate":
                if path[1] not in MEMBERS or MEMBERS[path[1]].shares:
                    raise KeyError
                if self.demo:
                    raise Stop("演练模式不改程序路径")
                folder = desktop.pick_folder("", f"{MEMBERS[path[1]].cli} 装在哪个文件夹")
                if folder:
                    self.setup.locate(path[1], Path(folder))
            elif path[2] == "logout":
                if self.busy():
                    raise Stop("还有任务在跑，等它做完再退出登录")
                borrowed = path[1] == "gemini" and self.config.advising  # Claude 借的也是这个账号
                self.setup.logout(path[1])
                # 旧账号开的会话，换了账号多半接不上：作废，下次带着对话内容重新开
                for body_name in (path[1], *(["claude"] if borrowed else [])):
                    self.engine.forget_sessions(body_name)
            else:
                self.setup.start(path[1], path[2])
            return self.state()
        if path == ["open-file"]:
            desktop.open_file(self._find(str(body.get("scope") or ""), str(body.get("path") or ""))[0])
            return {"ok": True}
        if path == ["open-url"]:
            return {"ok": desktop.open_external(str(body.get("url") or ""))}
        if path == ["open-folder"]:  # 只开这两个：数据文件夹，或者新项目默认放的那个文件夹
            which = {"data": self.engine.data, "works": self.engine.works}.get(str(body.get("which")))
            if which is None:
                raise KeyError
            return {"ok": desktop.open_folder(which)}
        if path == ["pick-folder"]:
            return {"path": desktop.pick_folder(str(body.get("initial") or ""))}
        if path == ["workspace"]:
            folder = Path(str(body.get("path") or ""))
            if not folder.is_absolute() or not folder.is_dir():
                raise Stop("项目文件夹不存在")
            if body.get("init") is True:
                gitops.init_repo(folder)
            root = gitops.repo_root(folder)
            return {"path": str(folder), "git": bool(root), "root": str(root or "")}
        raise KeyError


def make_server(app: App, port: int) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "TriBody"

        def log_message(self, *args: Any) -> None:
            pass

        def _send(self, code: int, body: bytes, kind: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", CSP)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code: int, value: Any) -> None:
            self._send(code, json.dumps(value, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def _host_ok(self) -> bool:
            port_now = self.server.server_address[1]
            return self.headers.get("Host", "") in (f"127.0.0.1:{port_now}", f"localhost:{port_now}")

        def _handle(self, method: str) -> None:
            try:
                self._route(method)
            except (BrokenPipeError, ConnectionError):
                self.close_connection = True

        def _route(self, method: str) -> None:
            # 先读完请求体，否则提前返回错误时会污染同一连接上的下一个请求。
            raw = b""
            if method == "POST":
                try:
                    size = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    size = -1
                upload = self.path.split("?")[0] in UPLOADS
                if not 0 <= size <= (MAX_UPLOAD if upload else MAX_BODY):
                    self.close_connection = True
                    return self._json(413, {"error": "内容太长"})
                raw = self.rfile.read(size)
            if not self._host_ok():
                return self._json(403, {"error": "拒绝访问"})
            url = urlsplit(self.path)
            if url.path == "/health":
                return self._json(200, {"app": "tribody", "demo": app.demo, "version": __version__})
            if url.path == "/browser-tool" and method == "POST":
                # 命令行挂上的工具服务从这里进来。它没有页面令牌，认的是这一步专用、做完就作废的口令。
                try:
                    body = json.loads(raw or b"{}")
                    return self._json(200, app.engine.browser.call(str(body.get("key", "")), str(body.get("tool", "")), body.get("args") if isinstance(body.get("args"), dict) else {}))
                except Refused as exc:
                    return self._json(200, {"error": str(exc)})
                except (ValueError, AttributeError):
                    return self._json(400, {"error": "请求格式不对"})
            if url.path == "/web-tool" and method == "POST":
                # 下载文件：读网页的那个工具服务从这里进来，认的也是这一步专用的口令。问用户、存文件都在后台做。
                try:
                    body = json.loads(raw or b"{}")
                    return self._json(200, app.engine.downloads.save(str(body.get("key", "")), str(body.get("url", "")), str(body.get("name") or "")))
                except Refused as exc:
                    return self._json(200, {"error": str(exc)})
                except (ValueError, AttributeError):
                    return self._json(400, {"error": "请求格式不对"})
            if url.path == "/step-tools" and method == "POST":
                # 转接插件的那个工具服务从这里进来，认的同样是这一步专用的口令。
                try:
                    body = json.loads(raw or b"{}")
                    key, plugins = str(body.get("key", "")), app.engine.plugins
                    if body.get("op") == "list":
                        return self._json(200, {"tools": plugins.listing(key)})
                    return self._json(200, plugins.call(key, str(body.get("tool", "")), body.get("args") if isinstance(body.get("args"), dict) else {}))
                except Refused as exc:
                    return self._json(200, {"error": str(exc)})
                except (ValueError, AttributeError):
                    return self._json(400, {"error": "请求格式不对"})
            if not url.path.startswith("/api/"):
                return self._static(url.path) if method == "GET" else self._json(404, {"error": "不存在"})
            if not secrets.compare_digest(self.headers.get("X-TriBody-Token", "").encode(), app.token.encode()):
                return self._json(403, {"error": "页面已过期，请刷新"})
            parts = [p for p in url.path[5:].split("/") if p]
            try:
                if method == "GET" and parts == ["image"]:
                    return self._send(200, *app.image(parse_qs(url.query).get("path", [""])[0]))
                if method == "GET":
                    value = app.get(parts, {k: v[0] for k, v in parse_qs(url.query).items()})
                elif url.path in UPLOADS:
                    name = unquote(self.headers.get("X-File-Name", ""))
                    value = app.engine.save_upload(name, raw) if parts == ["upload"] else app.engine.docs.add(name, raw)
                else:
                    body = json.loads(raw or b"{}")
                    if not isinstance(body, dict):
                        raise ValueError("请求格式不对")
                    value = app.post(parts, body)
            except KeyError:
                return self._json(404, {"error": "不存在"})
            except (Stop, CannotShow, ValueError, gitops.GitError) as exc:
                return self._json(400, {"error": str(exc)})
            return self._json(200, value)

        def _static(self, path: str) -> None:
            try:  # 文件名可能是中文（桌宠的动画），地址里是转过码的
                file = (WEB / (unquote(path).lstrip("/") or "index.html")).resolve()
                found = file.is_relative_to(WEB) and file.is_file()
            except (OSError, ValueError):
                found = False
            if not found:
                return self._json(404, {"error": "不存在"})
            data = file.read_bytes()
            if file.name == "index.html":
                data = data.replace(b"__TOKEN__", app.token.encode())
            kind = {".js": "text/javascript", ".svg": "image/svg+xml"}.get(file.suffix) or \
                mimetypes.guess_type(file.name)[0] or "application/octet-stream"
            self._send(200, data, f"{kind}; charset=utf-8")

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

    class Server(ThreadingHTTPServer):
        daemon_threads = True
        # Windows 上 SO_REUSEADDR 会让两个进程同时占一个端口，必须关掉。
        allow_reuse_address = False

        def server_bind(self) -> None:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            super().server_bind()

    server = Server(("127.0.0.1", port), Handler)
    app.engine.browser.url = app.engine.plugins.url = app.engine.downloads.url = f"http://127.0.0.1:{server.server_address[1]}"  # 工具服务回来找星枢时用
    return server


def start(app: App, port: int) -> ThreadingHTTPServer:
    server = make_server(app, port)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    threading.Thread(target=app.detect, daemon=True).start()
    threading.Thread(target=app.updater.tick, daemon=True).start()
    threading.Thread(target=app.keep_fresh, daemon=True).start()
    app.engine.plugins.warm()
    return server
