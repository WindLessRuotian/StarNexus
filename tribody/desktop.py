"""桌面外壳：装了 Electron 就用它，没装就退回系统自带 Edge（或 Chrome）的应用窗口；另有几个系统功能。"""

from __future__ import annotations

import os
import shutil
import subprocess
import webbrowser
from pathlib import Path

from .config import ROOT, helper
from .process import NO_WINDOW

SHELL = Path(__file__).resolve().parent.parent / "desktop"


def electron() -> Path | None:
    exe = SHELL / "node_modules/electron/dist" / ("electron.exe" if os.name == "nt" else "electron")
    return exe if exe.is_file() else None


def browser() -> str | None:
    for var in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        base = os.environ.get(var)
        for rel in ("Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"):
            if base and (Path(base) / rel).is_file():
                return str(Path(base) / rel)
    return shutil.which("msedge") or shutil.which("google-chrome") or shutil.which("chromium")


def open_window(url: str, profile: Path) -> subprocess.Popen | None:
    """独立的用户目录让窗口自成一个进程，关窗口就能知道该退出了。"""
    app = electron()
    if app:
        # 从别的 Electron 程序（例如 Claude 桌面端）里启动时可能带着这类变量，会让它不当窗口程序运行。
        env = {k: v for k, v in os.environ.items() if not k.startswith(("ELECTRON_", "CLAUDE_CODE_", "NODE_OPTIONS"))}
        return subprocess.Popen([str(app), str(SHELL), f"--url={url}", f"--data={profile.with_name('app')}"], env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    exe = browser()
    if not exe:
        webbrowser.open(url)
        return None
    return subprocess.Popen([exe, f"--app={url}", f"--user-data-dir={profile}", "--window-size=1280,860",
                             "--no-first-run", "--no-default-browser-check", "--disable-sync"])


# 用系统程序打开资料库里的文件时，只放行文档类，不放行能运行的东西。
OPENABLE = {".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".txt", ".md", ".csv", ".png", ".jpg", ".jpeg", ".gif", ".webp"}


def open_file(path: Path) -> None:
    if path.suffix.lower() not in OPENABLE:
        raise ValueError("这种文件不能从星枢里直接打开")
    if not path.is_file():
        raise ValueError("文件已经不在了")
    os.startfile(path)


def open_external(url: str) -> bool:
    """用系统默认浏览器打开。只接受网页地址，不让界面借此启动别的程序。"""
    if not url.startswith(("http://", "https://")):
        raise ValueError("只能打开 http 或 https 开头的网址")
    return webbrowser.open(url)


def open_folder(path: Path) -> bool:
    """在资源管理器里打开一个文件夹。给哪个文件夹由调用的地方定，界面传不了任意路径。"""
    path.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        os.startfile(str(path))  # noqa: S606 这里只会是星枢自己的数据文件夹或作品文件夹
        return True
    return webbrowser.open(path.as_uri())


def pick_window(initial: str, title: str = "") -> None:
    import tkinter
    from tkinter import filedialog
    root = tkinter.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    print(filedialog.askdirectory(parent=root, title=title or "选择项目文件夹", initialdir=initial or None, mustexist=True))


def pick_folder(initial: str = "", title: str = "") -> str:
    # tkinter 必须在主线程运行，所以放进单独的进程。
    proc = subprocess.run(helper("pick-folder", initial, title), cwd=ROOT, capture_output=True,
                          text=True, encoding="utf-8", creationflags=NO_WINDOW)
    path = proc.stdout.strip()
    return str(Path(path)) if path else ""
