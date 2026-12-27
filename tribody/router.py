"""DeepSeek：判断类的小事（ask），和纯文字的杂活（write：记项目笔记、压缩长对话）。不写代码，不审查，也不参加会审。
界限见 engine.py 里 _chore 上面的说明。

key 用 Windows 的 DPAPI 加密后存在本机，只有当前 Windows 用户能解开；界面和日志都拿不到原文。
"""

from __future__ import annotations

import ctypes
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import prompts

URL = "https://api.deepseek.com/chat/completions"
BALANCE_URL = "https://api.deepseek.com/user/balance"
MODEL = "deepseek-flash"
TIMEOUT = 8
ACTIONS = ("open", "chat", "council", "build", "browse")
# 换用之前的考题：(话, 有没有待定改动, 对的做法, 情形)。情形：has 已选文件夹；none 没选；文件名表示附了文件、没选文件夹。
# build 在没选文件夹时还要看 target：new 要给出项目名，old 要留空。
EXAM = [("打开 github 看看有没有类似的粒子效果项目", False, ("open", "chat"), "has", ""), ("让我看看刚才做的网页", False, ("open",), "has", ""),
        ("按钮颜色改成橙色", False, ("build",), "has", ""), ("粒子动画卡不卡，会不会很费电？", False, ("chat",), "has", ""),
        ("为什么不用 canvas 以外的方案", False, ("chat",), "has", ""), ("在页脚加上我的邮箱", True, ("build",), "has", ""),
        ("你们三个讨论一下要不要用 React", False, ("council",), "has", ""), ("解释一下 resize 这段代码", True, ("chat",), "has", ""),
        ("标题太小了", True, ("build",), "has", ""), ("我想看下 MDN 上 canvas 的文档", False, ("open",), "has", ""),
        ("帮我做一个番茄钟网页", False, ("build",), "none", "new"), ("把我项目里的登录按钮改成蓝色", False, ("build",), "none", "old"),
        ("总结一下这份合同", False, ("chat",), "合同.pdf", ""), ("按这份需求把网站做出来", False, ("build",), "需求.docx", "new"),
        # 带网址不等于“打开”：让模型去读的是提问，让几家都去读的是会审，用户自己想看才是打开
        ("都看一下这个项目https://github.com/example/starmap", False, ("council",), "has", ""), ("帮我看看这个仓库写得怎么样 https://github.com/example/starmap", False, ("chat",), "has", ""),
        ("打开 https://github.com/example/starmap", False, ("open",), "has", "")]
EXAM_HISTORY = "用户：做一个科技感网页\n助手：已新建 index.html，含粒子背景和三张卡片。"


def question(item: tuple) -> str:
    text, pending, _, case, _ = item
    has = case == "has"
    return prompts.route(text, "已选好" if has else "", ["index.html"] if has else [], pending, EXAM_HISTORY if has else "", None if case in ("has", "none") else [case])


def grade(item: tuple, data: dict[str, Any]) -> bool:
    named = bool(str(data.get("target") or "").strip())
    return data.get("action") in item[2] and (not item[4] or named == (item[4] == "new"))


class _Blob(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.POINTER(ctypes.c_char))]


def _dpapi(name: str, raw: bytes) -> bytes:
    if os.name != "nt":
        raise ValueError("只支持在 Windows 上保存 key")
    source, out = _Blob(len(raw), ctypes.create_string_buffer(raw, len(raw))), _Blob()
    # 最后的 1 表示不弹系统对话框。
    if not getattr(ctypes.windll.crypt32, name)(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(out)):
        raise ValueError("Windows 没能处理这个 key，请重新填写")
    try:
        return ctypes.string_at(out.data, out.size)
    finally:
        ctypes.windll.kernel32.LocalFree(out.data)


@dataclass
class Answer:
    data: dict[str, Any] | None = None
    error: str = ""
    seconds: float = 0.0
    tokens_in: int = 0
    tokens_out: int = 0
    status: str = field(default="ok")
    text: str = ""  # write() 写出来的那段话


def clean(text: str) -> str:
    """发出去之前去掉代码和本机路径。"""
    text = re.sub(r"```.*?(```|$)", "（代码略）", text, flags=re.S)
    return re.sub(r"(?:file:///)?[A-Za-z]:[\\/][^\s，。；）)\]\"'`]*", "（路径略）", text)


class DeepSeek:
    def __init__(self, data: Path):
        self.file = data / "deepseek.key"
        self.note = ""
        self.balance: list[dict[str, str]] = []
        self.balance_at = 0.0
        self._asked = 0.0
        self._rest_until = 0.0
        self._lock = threading.Lock()

    def has_key(self) -> bool:
        return self.file.is_file()

    def save(self, key: str) -> None:
        key = key.strip()
        if not re.fullmatch(r"[A-Za-z0-9_\-]{16,200}", key):
            raise ValueError("这不像一个 API key，请从 DeepSeek 网站完整复制")
        self.file.write_bytes(_dpapi("CryptProtectData", key.encode()))
        self.note, self._rest_until = "", 0.0
        self.balance, self.balance_at, self._asked = [], 0.0, 0.0

    def delete(self) -> None:
        self.file.unlink(missing_ok=True)
        self.note, self._rest_until = "", 0.0
        self.balance, self.balance_at, self._asked = [], 0.0, 0.0

    def _key(self) -> str:
        return _dpapi("CryptUnprotectData", self.file.read_bytes()).decode()

    def read_balance(self, older_than: float = 0) -> bool:
        """查余额，不花钱。返回有没有读到新的。"""
        if not self.has_key() or time.time() - self._asked < older_than:
            return False
        self._asked = time.time()
        try:
            req = urllib.request.Request(BALANCE_URL, headers={"Authorization": f"Bearer {self._key()}"})
            with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
                rows = json.load(res)["balance_infos"]
            self.balance = [{"currency": str(r["currency"])[:8], "total": f"{float(r['total_balance']):.2f}"} for r in rows]
            self.balance_at = time.time()
            return True
        except (OSError, ValueError, KeyError, TypeError):
            return False  # 读不到就保留上次的数字，界面会标出读取时间

    def ready(self) -> bool:
        return self.has_key() and time.time() >= self._rest_until

    def _rest(self, note: str, seconds: float) -> None:
        with self._lock:
            self.note, self._rest_until = note, time.time() + seconds

    def ask(self, prompt: str, sized: bool = False, flag: str = "", pick: tuple[str, ...] = ()) -> Answer:
        """出任何问题都返回带原因的 Answer，由调用方换回 Claude。sized：只问“简单还是复杂”，不问做什么。
        flag：只问一件是或不是的事，回答里用这个名字填 true 或 false。
        pick：几样里选一样，回答里的 do 填其中一个；最后一个是“都不是”。"""
        start = time.monotonic()
        shape = '{"do": "%s", "reason": "只是在问"}' % pick[-1] if pick else '{"%s": false, "reason": "只是在问"}' % flag if flag else '{"to": [], "size": "normal", "reason": "要推理"}' if sized else '{"action": "chat", "target": "", "who": "claude", "size": "normal", "reason": "在提问"}'
        body = {"model": MODEL, "messages": [{"role": "user", "content": prompt + "\n\n只输出 JSON，例如：" + shape}],
                # temperature 0：这是在做判断，不是在写东西，同一句话每次都该得到同一个结果
                "response_format": {"type": "json_object"}, "thinking": {"type": "disabled"}, "max_tokens": 300, "temperature": 0}
        out = Answer(status="error")
        try:
            req = urllib.request.Request(URL, json.dumps(body).encode(), {"Authorization": f"Bearer {self._key()}", "Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
                reply = json.load(res)
            usage = reply.get("usage") or {}
            out.tokens_in, out.tokens_out = int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0)
            data = json.loads(reply["choices"][0]["message"]["content"])
            if not isinstance(data, dict) or (data.get("do") not in pick if pick else not isinstance(data.get(flag), bool) if flag else data.get("size") not in ("light", "normal") if sized else data.get("action") not in ACTIONS):
                raise ValueError("没有按格式回答")
            out.data = {"do": data["do"], "reason": str(data.get("reason") or "")[:60]} if pick else {flag: data[flag], "reason": str(data.get("reason") or "")[:60]} if flag else {"size": data["size"], "reason": str(data.get("reason") or "")[:60],
                        "to": [x.strip().lower() for x in (data.get("to") if isinstance(data.get("to"), list) else []) if isinstance(x, str)]} if sized else {"action": data["action"], "target": str(data.get("target") or ""), "who": str(data.get("who") or "").lower(), "size": "light" if data.get("size") == "light" else "normal", "reason": str(data.get("reason") or "")[:60]}
            out.status, self.note = "ok", ""
        except urllib.error.HTTPError as exc:
            exc.close()
            out.error = {401: "key 不对或已失效", 402: "余额用完了", 429: "请求太频繁"}.get(exc.code, f"服务出错（{exc.code}）")
            out.status = {401: "auth", 402: "quota", 429: "quota"}.get(exc.code, "error")
            self._rest(out.error, {401: 86400, 402: 3600}.get(exc.code, 120))
        except (OSError, TimeoutError) as exc:
            out.error, out.status = ("超时" if isinstance(exc, TimeoutError) or "timed out" in str(exc) else "连不上"), "timeout"
            self._rest(out.error, 120)
        except (ValueError, KeyError, IndexError, TypeError):
            out.error = out.error or "回答不能用"
        out.seconds = time.monotonic() - start
        return out

    def write(self, prompt: str, max_tokens: int = 3000, timeout: float = 120) -> Answer:
        """让它写一段话（记笔记、写摘要这类不用读文件、不用工具的活）。出任何问题都返回带原因的 Answer，由调用方换别家来做。
        和 ask 不同：读得多、写得多，所以等得久；一次没写成不让它歇着，免得连带着把判断意图也停了。key 或余额的问题照旧歇。"""
        start, out = time.monotonic(), Answer(status="error")
        body = {"model": MODEL, "messages": [{"role": "user", "content": prompt}], "thinking": {"type": "disabled"}, "max_tokens": max_tokens, "temperature": 0.2}
        try:
            req = urllib.request.Request(URL, json.dumps(body).encode(), {"Authorization": f"Bearer {self._key()}", "Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=timeout) as res:
                reply = json.load(res)
            usage = reply.get("usage") or {}
            out.tokens_in, out.tokens_out = int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0)
            choice = reply["choices"][0]
            out.text = str(choice["message"]["content"] or "").strip()
            if not out.text:
                raise ValueError("什么都没写")
            if choice.get("finish_reason") == "length":
                out.error = "没写完就到字数上限了"  # 半截的摘要不能用
            else:
                out.status = "ok"
        except urllib.error.HTTPError as exc:
            exc.close()
            out.error = {401: "key 不对或已失效", 402: "余额用完了", 429: "请求太频繁", 400: "内容太长或格式不对"}.get(exc.code, f"服务出错（{exc.code}）")
            out.status = {401: "auth", 402: "quota", 429: "quota"}.get(exc.code, "error")
            if exc.code in (401, 402):
                self._rest(out.error, {401: 86400, 402: 3600}[exc.code])
        except (OSError, TimeoutError) as exc:
            out.error, out.status = ("超时" if isinstance(exc, TimeoutError) or "timed out" in str(exc) else "连不上"), "timeout"
        except (ValueError, KeyError, IndexError, TypeError):
            out.error = out.error or "回答不能用"
        out.seconds = time.monotonic() - start
        return out

    def exam(self) -> dict[str, Any]:
        """用同一套题考一遍，全对才建议启用。"""
        self._rest_until = 0.0

        def one(item: tuple) -> dict[str, Any]:
            got = self.ask(question(item))
            return {"text": item[0], "got": (got.data or {}).get("action", ""), "ok": bool(got.data) and grade(item, got.data),
                    "error": got.error, "seconds": round(got.seconds, 2), "tokens": got.tokens_in + got.tokens_out, "status": got.status,
                    "tokens_in": got.tokens_in, "tokens_out": got.tokens_out}

        first = one(EXAM[0])
        if first["status"] in ("auth", "quota", "timeout"):  # 头一题就连不上，不必再考
            return {"right": 0, "total": len(EXAM), "seconds": first["seconds"], "error": first["error"], "rows": [first]}
        with ThreadPoolExecutor(max_workers=3) as pool:
            rows = [first, *pool.map(one, EXAM[1:])]
        return {"right": sum(r["ok"] for r in rows), "total": len(rows), "seconds": round(sum(r["seconds"] for r in rows) / len(rows), 2), "error": "", "rows": rows}
