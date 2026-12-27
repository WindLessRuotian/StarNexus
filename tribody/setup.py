"""配置向导的后台：装官方命令行、拉起登录、盯着结果。

安装只运行下面写死的官方命令；登录由用户自己在浏览器里完成，星枢不经手密码。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
from collections import deque
from pathlib import Path
from typing import Any, Callable

from .bodies import Body, make
from .config import Config
from .governor import Governor
from .members import BODIES, MEMBERS
from .process import NO_WINDOW, kill_tree


def _script(url: str) -> list[str]:
    return ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
            f"[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; irm {url} | iex"]


GIT_SOURCE = "winget install Git.Git（微软软件源）"
GIT_INSTALL = ["winget", "install", "--id", "Git.Git", "-e", "--source", "winget", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"]
# 各家怎么装、怎么登录、怎么退出，都按成员登记表（members.py）里写的来。下面三张表留给测试替换其中一项用：这里有就用这里的，没有才看登记表。
INSTALL: dict[str, list[str]] = {}
LOGIN: dict[str, list[str]] = {}
LOGOUT: dict[str, list[str]] = {}
LOGOUT_LIMIT = 60


def source(name: str) -> str:
    return GIT_SOURCE if name == "git" else MEMBERS[name].source


def install_command(name: str) -> list[str]:
    return INSTALL.get(name) or (GIT_INSTALL if name == "git" else _script(MEMBERS[name].source))


def login_args(name: str) -> list[str]:
    return LOGIN.get(name) or list(MEMBERS[name].login)


def logout_args(name: str) -> list[str]:
    """各家命令行自带的退出登录。"""
    return LOGOUT.get(name) or list(MEMBERS[name].logout)
INSTALL_LIMIT = 900
LOGIN_LIMIT = 900


def search(folder: Path, exe: str, depth: int = 4, limit: int = 4000) -> list[Path]:
    """在用户选的文件夹里找某个命令行程序，浅的排前面。只看几层，碰到依赖包的文件夹不进去，免得选了整个盘时一直找下去。"""
    names = [f"{exe}.exe", f"{exe}.cmd"] if os.name == "nt" else [exe]
    found, level = [], [folder]
    for _ in range(depth):
        below = []
        for place in level:
            found += [place / n for n in names if (place / n).is_file()]
            try:
                below += [p for p in sorted(place.iterdir()) if p.is_dir() and p.name.lower() not in ("node_modules", "$recycle.bin", "windows") and not p.name.startswith(".")]
            except OSError:
                pass  # 没权限看的跳过
        level = below[:limit]
    return found


def refresh_path() -> None:
    """刚装好的程序写进了系统 PATH，但本进程的 PATH 还是启动时的，从注册表补上。"""
    if os.name != "nt":
        return
    import winreg
    have = os.environ.get("PATH", "").split(os.pathsep)
    seen = {p.rstrip("\\").lower() for p in have}
    for hive, key in ((winreg.HKEY_CURRENT_USER, "Environment"),
                      (winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")):
        try:
            with winreg.OpenKey(hive, key) as k:
                value = winreg.ExpandEnvironmentStrings(str(winreg.QueryValueEx(k, "Path")[0]))
        except OSError:
            continue
        for part in value.split(os.pathsep):
            if part and part.rstrip("\\").lower() not in seen:
                seen.add(part.rstrip("\\").lower())
                have.append(part)
    os.environ["PATH"] = os.pathsep.join(have)


class Setup:
    def __init__(self, config: Config, gov: Governor, detect: Callable[[], None], changed: Callable[[], Any], demo: bool = False):
        self.config, self.gov, self.detect, self.changed, self.demo = config, gov, detect, changed, demo
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}

    def names(self) -> list[str]:
        return ["git", *BODIES]

    def _body(self, name: str) -> Body:
        """这里装的、登录的 Claude 说的都是订阅版那个程序：即使眼下借的是 Gemini 自带的那份，也按常规策略里的路径找它。"""
        return make(name, self.config.peek(False) if name == "claude" else self.config.get())

    def view(self) -> list[dict[str, Any]]:
        out = []
        for name in self.names():
            with self._lock:
                job = self._jobs.get(name) or {}
                row = {"id": name, "label": "Git" if name == "git" else MEMBERS[name].label, "cli": "" if name == "git" else MEMBERS[name].cli,
                       "account": "" if name == "git" else MEMBERS[name].account, "optional": name != "git" and MEMBERS[name].optional,
                       "shares": "" if name == "git" else MEMBERS[name].shares,  # 借别家的命令行和登录的：没有自己的“安装”“去登录”
                       "can_logout": name != "git" and bool(logout_args(name)), "source": source(name), "phase": job.get("phase", ""), "error": job.get("error", ""), "log": list(job.get("log", ()))[-6:]}
            if name == "git":
                row["installed"], row["login"] = shutil.which("git") is not None, True
            else:
                row["installed"], row["login"] = self.gov.native() if name == "claude" else self.gov.facts(name)
            out.append(row)
        return out

    def start(self, name: str, action: str) -> None:
        if name not in self.names() or action not in ("install", "login") or (name == "git" and action == "login"):
            raise KeyError
        if name in MEMBERS and MEMBERS[name].shares:
            raise ValueError(f"它借的是 {MEMBERS[MEMBERS[name].shares].label} 的命令行和登录，到 {MEMBERS[MEMBERS[name].shares].label} 那一行去装、去登录")
        if self.demo:
            raise ValueError("演练模式不安装也不登录")
        with self._lock:
            if self._jobs.get(name, {}).get("phase"):
                raise ValueError("这一项正在进行")
            self._jobs[name] = {"phase": action, "error": "", "log": deque(maxlen=40), "proc": None, "stop": False}
        self.changed()
        threading.Thread(target=self._go, args=(name, action), daemon=True).start()

    def logout(self, name: str) -> None:
        """退出这一家命令行的登录（换账号前用）。跑的是它自带的退出命令，星枢不碰它存的凭据。很快，所以等它跑完再返回。"""
        if name not in MEMBERS or not logout_args(name):
            raise KeyError
        if self.demo:
            raise ValueError("演练模式不安装也不登录")
        body = self._body(name)
        cmd = body.command()
        if not cmd:
            raise ValueError("还没安装")
        with self._lock:
            if self._jobs.get(name, {}).get("phase"):
                raise ValueError("这一项正在进行")
            job = self._jobs[name] = {"phase": "logout", "error": "", "log": deque(maxlen=40), "proc": None, "stop": False}
        error = ""
        try:
            done = subprocess.run([*cmd, *logout_args(name)], env=body.env(), cwd=Path.home(), stdin=subprocess.DEVNULL, capture_output=True,
                                  text=True, encoding="utf-8", errors="replace", timeout=LOGOUT_LIMIT, creationflags=NO_WINDOW)
            job["log"].extend(line.strip()[:200] for line in (done.stdout + "\n" + done.stderr).splitlines() if line.strip())
        except subprocess.TimeoutExpired:
            error = "退出登录的命令一直没有结束，已停下。"
        except OSError as exc:
            error = f"启动失败：{exc}"
        # 换了账号，之前量到的额度、冷却、调用次数都不作数了
        self.gov.forget(name)
        self.detect()
        state = body.login_state()
        if state is True:
            error = error or "没有退出成功，它还是登录着的。看看下面的输出。"
        elif state is None and not error:
            self.gov.signed_out(name)  # 有的命令行查不出“没登录”，这里是刚亲手退出的，直接记上
        with self._lock:
            job["phase"], job["error"] = "", error
        self.changed()
        if error:
            raise ValueError(error)

    def locate(self, name: str, folder: Path) -> str:
        """已经装了但没找到（装在别的盘、别的 Windows 账号下装的）：用户指一下文件夹，找到能运行的就记住。返回找到的路径。"""
        if name not in MEMBERS or MEMBERS[name].shares:
            raise KeyError
        if self.demo:
            raise ValueError("演练模式不改程序路径")
        cfg = self.config.peek(False) if name == "claude" else self.config.get()
        for path in search(folder, make(name, cfg).exe):
            trial = {**cfg, "bodies": {**cfg["bodies"], name: {**cfg["bodies"][name], "bin": str(path)}}}
            ran = make(name, trial)._query("--version")
            if ran and ran.returncode == 0:
                advising = self.config.advising
                if name == "claude":
                    self.config.advise(False)  # 找到的是订阅版那个程序，要记在常规策略里，不能记成借 Gemini 额度时用的那个
                self.config.update({"bodies": {name: {"bin": str(path)}}})
                self.config.advise(advising)
                with self._lock:
                    self._jobs.pop(name, None)  # 之前“已取消”“没有装成”那些话不作数了
                self.detect()
                self.changed()
                return str(path)
        raise ValueError(f"这个文件夹里没找到能运行的 {MEMBERS[name].cli}。请选它的安装文件夹，里面（或者里面的 bin 文件夹）应该有 {make(name, cfg).exe}.cmd 或 {make(name, cfg).exe}.exe。")

    def cancel(self, name: str) -> None:
        with self._lock:
            job = self._jobs.get(name) or {}
            job["stop"] = True
            proc = job.get("proc")
        if proc:
            kill_tree(proc)

    def close(self) -> None:
        for name in list(self._jobs):
            if self._jobs[name].get("phase"):
                self.cancel(name)

    def _go(self, name: str, action: str) -> None:
        job = self._jobs[name]
        try:
            error = (self._install if action == "install" else self._login)(name, job)
        except OSError as exc:
            error = "没找到 winget。请到 https://git-scm.com/download/win 下载安装 Git，再点“重新检测”。" if name == "git" else f"启动失败：{exc}"
        refresh_path()
        if action == "login" and not error and not job["stop"] and name in MEMBERS and MEMBERS[name].optional:
            self.config.update({"bodies": {name: {"enabled": True}}})  # 可选的成员默认不启用：用户特意把它登录好了，就是要用它
        self.detect()
        with self._lock:
            job["phase"], job["proc"], job["error"] = "", None, "已取消" if job["stop"] else error
        self.changed()

    def _install(self, name: str, job: dict[str, Any]) -> str:
        env = Body({}).env() | {"CODEX_NON_INTERACTIVE": "1"}
        proc = subprocess.Popen(install_command(name), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, creationflags=NO_WINDOW)
        job["proc"] = proc
        timer = threading.Timer(INSTALL_LIMIT, kill_tree, (proc,))
        timer.start()
        try:
            for raw in proc.stdout:
                line = raw.decode("utf-8", errors="replace").strip().split("\r")[-1].strip()  # 进度条只留最后一帧
                if len(line) > 1:
                    job["log"].append(line[:200])
                    self.changed()
            code = proc.wait()
        finally:
            timer.cancel()
        refresh_path()
        found = shutil.which("git") if name == "git" else self._body(name).command()
        if found:
            return ""
        return f"没有装成（退出码 {code}）。看看上面的输出；多半是网络连不上官方下载地址。"

    def _login(self, name: str, job: dict[str, Any]) -> str:
        body = self._body(name)
        cmd = body.command()
        if not cmd:
            return "还没安装"
        # 开一个看得见的窗口：它会自动打开浏览器；万一要粘贴验证码，也在这个窗口里粘贴。
        proc = subprocess.Popen([*cmd, *login_args(name)], env=body.env(), cwd=Path.home(), creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0))
        job["proc"] = proc
        for _ in range(LOGIN_LIMIT // 3):
            try:
                proc.wait(timeout=3)
                break
            except subprocess.TimeoutExpired:
                if MEMBERS[name].polled and body.login_state() is True:  # 能安静查登录状态的边等边查；不能的等它自己退出再查
                    try:
                        proc.wait(timeout=5)  # 让它自己收尾
                    except subprocess.TimeoutExpired:
                        kill_tree(proc)
                    break
        else:
            kill_tree(proc)
            return "等了 15 分钟还没登录完，已停下。可以再点一次。"
        return "" if body.login_state() is True else "还没登录成功。可以再点一次；如果浏览器里提示账号或地区不可用，要先在官网解决。"
