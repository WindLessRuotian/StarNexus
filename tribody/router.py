"""DeepSeek：判断类的小事（ask），和纯文字的杂活（write：记项目笔记、压缩长对话）。不写代码，不审查，也不参加会审。
界限见 engine.py 里 _chore 上面的说明。

key 用 Windows 的 DPAPI 加密后存在本机，只有当前 Windows 用户能解开；界面和日志都拿不到原文。
"""

from __future__ import annotations

import ctypes
import hashlib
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
# 换用之前的考题，考的就是它平时做的预检：（这句话，上一轮是谁回答的，上一轮你说的和回答的开头，难易，接着对谁说）。
# 难易填 None 是两可，不算分。
_BEFORE = ("评价一下这个网页", "结论：能用。第一，动画太多，手机上会卡；第二，标题对比度不够。")
EXAM = [("你好", (), ("", ""), "light", ()), ("把“谢谢你的帮助”翻译成英文", (), ("", ""), "light", ()), ("按钮颜色改成橙色", (), ("", ""), "light", ()),
        ("一公里等于多少米", (), ("", ""), "light", ()), ("登录后偶尔会跳回首页，查一下原因", (), ("", ""), "normal", ()), ("设计一下订单和退款的数据库表", (), ("", ""), "normal", ()),
        ("你们讨论一下要不要用 React", (), ("", ""), "normal", ()), ("给支付接口加上重试", (), ("", ""), "normal", ()),
        ("帮我看看这个仓库写得怎么样 https://github.com/example/starmap", (), ("", ""), "normal", ()),
        ("那第二点呢", ("GPT",), _BEFORE, None, ("GPT",)), ("用浏览器看看效果", ("GPT",), _BEFORE, None, ("GPT",)), ("你们再想想", ("Claude", "千问"), _BEFORE, None, ("Claude", "千问")),
        ("帮我做一个番茄钟网页", ("GPT",), _BEFORE, None, ()), ("综合一下，给我一个结论", ("Claude", "千问"), _BEFORE, None, ()), ("明天天气怎么样", ("GPT",), _BEFORE, None, ())]


def question(item: tuple) -> str:
    text, spoke, before, _, _ = item
    return prompts.precheck(text, None, list(spoke), *before)


def grade(item: tuple, data: dict[str, Any]) -> bool:
    return data.get("size") == (item[3] or data.get("size")) and set(data.get("to") or []) == {x.lower() for x in item[4]}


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
        self._opens: dict[tuple[str, int], bool] = {}
        self.note = ""
        self.balance: list[dict[str, str]] = []
        self.balance_at = 0.0
        self._asked = 0.0
        self._rest_until = 0.0
        self._lock = threading.Lock()

    def _files(self) -> list[Path]:
        """加密跟着 Windows 账号走，别的账号存的在这里解不开。两个账号共用一份数据时，后来的那个存在自己名下的文件里，不顶掉前一个的。"""
        who = f"{os.environ.get('USERDOMAIN', '')}\\{os.environ.get('USERNAME', '')}".lower()
        return [self.file.with_name(f"{self.file.stem}-{hashlib.sha256(who.encode()).hexdigest()[:8]}{self.file.suffix}"), self.file]

    def _readable(self, path: Path) -> bool:
        try:
            stamp = (str(path), path.stat().st_mtime_ns)
        except OSError:
            return False
        if stamp not in self._opens:  # 界面每次刷新都会问，解过一次就记住结果
            try:
                self._opens[stamp] = bool(_dpapi("CryptUnprotectData", path.read_bytes()))
            except (OSError, ValueError):
                self._opens[stamp] = False
        return self._opens[stamp]

    def has_key(self) -> bool:
        """有没有能用的 key。文件在、但这个账号解不开的不算。"""
        return any(self._readable(p) for p in self._files())

    def locked(self) -> bool:
        """存过 key，但是用别的 Windows 账号存的，这里解不开，要重新填。"""
        return not self.has_key() and any(p.is_file() for p in self._files())

    def save(self, key: str) -> None:
        key = key.strip()
        if not re.fullmatch(r"[A-Za-z0-9_\-]{16,200}", key):
            raise ValueError("这不像一个 API key，请从 DeepSeek 网站完整复制")
        mine, shared = self._files()
        dest = mine if mine.is_file() or (shared.is_file() and not self._readable(shared)) else shared
        dest.write_bytes(_dpapi("CryptProtectData", key.encode()))
        self._opens.clear()
        self.note, self._rest_until = "", 0.0
        self.balance, self.balance_at, self._asked = [], 0.0, 0.0

    def delete(self) -> None:
        for path in self._files():
            if self._readable(path):  # 别的账号存的不归这里删
                path.unlink(missing_ok=True)
        self.note, self._rest_until = "", 0.0
        self.balance, self.balance_at, self._asked = [], 0.0, 0.0

    def _key(self) -> str:
        path = next((p for p in self._files() if self._readable(p)), None)
        if not path:
            raise ValueError("没有能用的 DeepSeek key")
        return _dpapi("CryptUnprotectData", path.read_bytes()).decode()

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
        """出任何问题都返回带原因的 Answer，由调用方决定怎么办。sized：预检，问简单还是复杂、接着对谁说。
        flag：只问一件是或不是的事，回答里用这个名字填 true 或 false。
        pick：几样里选一样，回答里的 do 填其中一个；最后一个是“都不是”。"""
        start = time.monotonic()
        shape = '{"do": "%s", "reason": "只是在问"}' % pick[-1] if pick else '{"%s": false, "reason": "只是在问"}' % flag if flag else '{"to": [], "size": "normal", "reason": "要推理"}'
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
            if not isinstance(data, dict) or (data.get("do") not in pick if pick else not isinstance(data.get(flag), bool) if flag else data.get("size") not in ("light", "normal")):
                raise ValueError("没有按格式回答")
            why = {"reason": str(data.get("reason") or "")[:60]}
            if pick or flag:
                out.data = {"do": data["do"], **why} if pick else {flag: data[flag], **why}
            else:
                out.data = {"size": data["size"], **why, "to": [x.strip().lower() for x in (data.get("to") if isinstance(data.get("to"), list) else []) if isinstance(x, str)]}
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
            got = self.ask(question(item), sized=True)
            said = got.data or {}
            return {"text": item[0], "got": f"{'简单' if said.get('size') == 'light' else '普通'}，接着对 {'、'.join(said.get('to') or []) or '没有谁'} 说" if said else "", "ok": bool(got.data) and grade(item, got.data),
                    "error": got.error, "seconds": round(got.seconds, 2), "tokens": got.tokens_in + got.tokens_out, "status": got.status,
                    "tokens_in": got.tokens_in, "tokens_out": got.tokens_out}

        first = one(EXAM[0])
        if first["status"] in ("auth", "quota", "timeout"):  # 头一题就连不上，不必再考
            return {"right": 0, "total": len(EXAM), "seconds": first["seconds"], "error": first["error"], "rows": [first]}
        with ThreadPoolExecutor(max_workers=3) as pool:
            rows = [first, *pool.map(one, EXAM[1:])]
        return {"right": sum(r["ok"] for r in rows), "total": len(rows), "seconds": round(sum(r["seconds"] for r in rows) / len(rows), 2), "error": "", "rows": rows}
