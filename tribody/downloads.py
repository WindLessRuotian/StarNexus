"""下载文件：模型用 xs_web 的 web_save 提出来，这里问过用户，再把文件存进这一步的工作目录（项目的隔离副本）。

只保存，不运行，也不解压。每次都问，不记住网站：同一个网站上也有该下和不该下的文件。
文件跟着这一轮的改动走：用户点了“应用”才进他的项目，撤回或放弃时一起消失。
"""

from __future__ import annotations

import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

from . import gitops, web_mcp
from .browser import Refused

FOLDER = "downloads"
MAX_BYTES = 200 * 1024 * 1024
SLOW = 180  # 秒。连同等用户点头的两分钟，要落在各家命令行等一个工具的时限以内
ASK = "下载文件"  # 问用户的那段话以它开头，界面靠它认出这是下载
# 下载下来能直接跑起来的那些：问用户时要标明
RUNNABLE = {".exe", ".msi", ".msix", ".bat", ".cmd", ".com", ".scr", ".ps1", ".vbs", ".js", ".jse", ".wsf", ".hta", ".jar", ".dll", ".lnk", ".reg",
            ".sh", ".app", ".dmg", ".pkg", ".deb", ".rpm", ".apk", ".appimage"}
RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}


def human(n: int) -> str:
    return f"{n} 字节" if n < 1024 else f"{n / 1024:.0f} KB" if n < 1024 * 1024 else f"{n / 1024 / 1024:.1f} MB"


def clean(name: str) -> str:
    """只留文件名本身：不带路径，不带 Windows 上不能用的字符。"""
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", urllib.parse.unquote(name).replace("\\", "/").rsplit("/", 1)[-1]).strip(" .")[:120]
    if not name:
        return "download"
    return "_" + name if name.split(".")[0].upper() in RESERVED else name


class Downloads:
    def __init__(self) -> None:
        self.url = ""  # 本机服务的地址，服务起来以后填上
        self._lock = threading.Lock()
        self._steps: dict[str, dict[str, Any]] = {}

    def open(self, cwd: Path, log: Callable[[str], None], confirm: Callable[[str], str]) -> dict[str, str]:
        """给这一步发一个口令。confirm(要做的事) 去问用户，返回 once 或 deny。口令只在这一步里有效。"""
        key = secrets.token_urlsafe(24)
        with self._lock:
            self._steps[key] = {"cwd": Path(cwd), "log": log, "confirm": confirm}
        return {"XS_WEB_URL": self.url, "XS_WEB_KEY": key}

    def close(self, env: dict[str, str] | None) -> None:
        with self._lock:
            self._steps.pop((env or {}).get("XS_WEB_KEY", ""), None)

    def _open(self, url: str):
        req = urllib.request.Request(url, headers={"User-Agent": web_mcp.AGENT, "Accept": "*/*"})
        return urllib.request.build_opener(web_mcp._Careful()).open(req, timeout=web_mcp.TIMEOUT)

    def save(self, key: str, url: str, name: str = "") -> dict[str, Any]:
        with self._lock:
            step = self._steps.get(key)
        if not step:
            raise Refused("这一步已经结束了，不能再下载。")
        try:
            url = web_mcp.check(url)
            with self._open(url) as res:  # 先只看一眼：多大、叫什么、最后落在哪个地址
                final, size, hinted = res.geturl(), res.headers.get("Content-Length"), res.headers.get_filename()
        except web_mcp.Refused as exc:
            raise Refused(str(exc)) from None
        except urllib.error.HTTPError as exc:
            exc.close()
            raise Refused(f"网站返回了 {exc.code}（{exc.reason}），没有下载") from None
        except (OSError, ValueError) as exc:
            raise Refused(f"没连上这个地址：{exc}") from None
        size = int(size) if size and size.isdigit() else 0
        if size > MAX_BYTES:
            raise Refused(f"这个文件有 {human(size)}，超过了 {human(MAX_BYTES)} 的上限，没有下载")
        name = clean(name or hinted or urllib.parse.urlsplit(final).path)
        folder = step["cwd"] / FOLDER
        dest, n = folder / name, 1
        while dest.exists():
            n += 1
            dest = folder / (f"{Path(name).stem} ({n}){Path(name).suffix}")
        runnable = dest.suffix.lower() in RUNNABLE
        ask = (f"{ASK}\n网址：{final}\n大小：{human(size) if size else '网站没说'}\n存到：{FOLDER}/{dest.name}"
               + ("\n这是可以直接运行的文件。星枢只保存，不会运行它；要不要运行由你自己决定。" if runnable else ""))
        if step["confirm"](ask) == "deny":
            raise Refused("用户没有同意下载。不要换别的办法去下载同一个文件。")
        part, got, start = dest.with_name(dest.name + ".part"), 0, time.monotonic()
        try:
            folder.mkdir(parents=True, exist_ok=True)
            with self._open(url) as res, part.open("wb") as out:
                while chunk := res.read(256 * 1024):
                    got += len(chunk)
                    if got > MAX_BYTES:
                        raise Refused(f"文件超过了 {human(MAX_BYTES)} 的上限，已停止，没有保存")
                    if time.monotonic() - start > SLOW:
                        raise Refused(f"下载了 {SLOW} 秒还没完（已下 {human(got)}），已停止，没有保存")
                    out.write(chunk)
            part.replace(dest)
        except Refused:
            part.unlink(missing_ok=True)
            raise
        except web_mcp.Refused as exc:
            part.unlink(missing_ok=True)
            raise Refused(str(exc)) from None
        except (OSError, ValueError) as exc:
            part.unlink(missing_ok=True)
            raise Refused(f"下载中断了：{exc}") from None
        step["log"](f"下载 {dest.name}（{human(got)}）")
        note = ""
        try:  # 项目自己把这个位置忽略掉了的话，“应用”时带不过去，得说一声
            gitops.git(step["cwd"], "check-ignore", "-q", f"{FOLDER}/{dest.name}")
            note = f"\n注意：这个项目的 .gitignore 忽略了 {FOLDER}/，用户点“应用”时它不会被带进项目。要告诉用户这一点。"
        except Exception:
            pass
        return {"text": f"已保存到 {FOLDER}/{dest.name}（{human(got)}）。只保存了文件，没有运行，也没有解压。{note}"}
