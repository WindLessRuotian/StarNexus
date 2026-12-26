"""本程序占了多少 CPU 和内存：后台自己，加上它拉起来的那些进程（各家的命令行、它们再开的子进程）。

界面那几个进程（窗口、内置浏览器、显卡进程）是桌面外壳的，由外壳自己报，这里不管；
但用 `python -m tribody` 这种开发方式启动时，窗口是后台拉起来的，会落在这里的“子进程”里，所以单独分一类（ui），
界面那边有外壳报的数就用外壳的，不重复算。

只在 Windows 上有数，别的系统返回空。CPU 是两次采样之间的平均，占的是整台机器（所有核）的百分之几，和任务管理器的算法一样。
内存按独占的算（不含和别的程序共用的部分），和任务管理器“进程”页的数字会有些出入。
"""

from __future__ import annotations

import ctypes
import os
import threading
import time
from typing import Any

UI = ("electron.exe", "msedge.exe", "chrome.exe", "starnexus.exe", "星枢.exe", "星枢顾问版.exe")  # 开发方式下由后台拉起来的窗口进程
_lock = threading.Lock()
_last: dict[int, tuple[float, float]] = {}  # 上次采样：进程号 → (已用的 CPU 秒数, 采样时刻)

if os.name == "nt":
    from ctypes import wintypes

    class _Entry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
                    ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long),
                    ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260)]

    class _Memory(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD), *[(n, ctypes.c_size_t) for n in (
            "PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage", "QuotaPagedPoolUsage", "QuotaPeakNonPagedPoolUsage",
            "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage", "PrivateUsage")]]

    _k = ctypes.WinDLL("kernel32", use_last_error=True)
    _k.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    _k.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    _k.Process32FirstW.argtypes = _k.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_Entry)]
    _k.OpenProcess.restype = wintypes.HANDLE
    _k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _k.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    _k.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(_Memory), wintypes.DWORD]
    _k.CloseHandle.argtypes = [wintypes.HANDLE]


def _table() -> dict[int, tuple[int, str]]:
    """此刻所有进程：进程号 → (父进程号, 程序名)。"""
    out: dict[int, tuple[int, str]] = {}
    snap = _k.CreateToolhelp32Snapshot(0x2, 0)
    if not snap or snap == wintypes.HANDLE(-1).value:
        return out
    try:
        entry = _Entry()
        entry.dwSize = ctypes.sizeof(_Entry)
        more = _k.Process32FirstW(snap, ctypes.byref(entry))
        while more:
            out[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile)
            more = _k.Process32NextW(snap, ctypes.byref(entry))
    finally:
        _k.CloseHandle(snap)
    return out


def _probe(pid: int) -> tuple[float, float, int] | None:
    """一个进程：(什么时候启动的, 已经用掉的 CPU 秒数, 独占内存字节数)。读不到（已经退出、没权限）返回 None。"""
    handle = _k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        made, gone, kernel, user = (wintypes.FILETIME() for _ in range(4))
        if not _k.GetProcessTimes(handle, *(ctypes.byref(x) for x in (made, gone, kernel, user))):
            return None
        ticks = lambda t: (t.dwHighDateTime << 32) | t.dwLowDateTime  # 单位是 100 纳秒
        memory = _Memory()
        memory.cb = ctypes.sizeof(_Memory)
        got = _k.K32GetProcessMemoryInfo(handle, ctypes.byref(memory), memory.cb)
        return ticks(made) / 1e7 - 11644473600, (ticks(kernel) + ticks(user)) / 1e7, memory.PrivateUsage if got else 0  # 启动时间换成和 time.time() 同一个起点
    finally:
        _k.CloseHandle(handle)


def _family(root: int) -> dict[int, tuple[str, int, tuple[float, float, int]]]:
    """root 和它的子子孙孙：进程号 → (程序名, 父进程号, 启动时间和用量)。进程号会被系统拿去重用，所以“父进程”得比自己启动得早才算数。"""
    table, out = _table(), {}
    kids: dict[int, list[int]] = {}
    for pid, (parent, _) in table.items():
        kids.setdefault(parent, []).append(pid)
    todo = [(root, 0.0)]
    while todo:
        pid, born = todo.pop()
        got = _probe(pid) if pid not in out else None
        if not got or got[0] < born - 1:
            continue
        out[pid] = (table.get(pid, (0, ""))[1], table.get(pid, (0, ""))[0], got)
        todo += [(kid, got[0]) for kid in kids.get(pid, []) if kid != pid]
    return out


def sample(root: int | None = None) -> dict[str, Any]:
    """现在的占用。返回 {"parts": [{"id", "count", "cpu", "mem"}], "cores": 核数}；cpu 是百分比，mem 是字节。
    CPU 是和上一次采样比出来的；头一回见到的进程没有上一次可比，就用它从启动到现在的平均。"""
    if os.name != "nt":
        return {"parts": [], "cores": os.cpu_count() or 1}
    root, cores, now, clock = root or os.getpid(), os.cpu_count() or 1, time.monotonic(), time.time()
    with _lock:
        family = _family(root)
        parts = {k: {"id": k, "count": 0, "cpu": 0.0, "mem": 0} for k in ("server", "tools", "ui")}
        under_ui: set[int] = set()
        for pid, (name, parent, (born, used, mem)) in sorted(family.items(), key=lambda x: x[1][2][0]):  # 按启动先后，父进程先于子进程
            if name.lower() == "conhost.exe":
                continue  # 命令行窗口的宿主，系统给每个控制台程序配的，不算模型的进程
            kind = "server" if pid == root else "ui" if name.lower() in UI or parent in under_ui else "tools"
            if kind == "ui":
                under_ui.add(pid)
            part = parts[kind]
            part["count"] += 1
            part["mem"] += mem
            before = _last.get(pid)
            spent, span = (used - before[0], now - before[1]) if before and now - before[1] > 0.05 else (used, clock - born)
            part["cpu"] += max(0.0, spent) / max(span, 0.05) / cores * 100
            if not before or now - before[1] > 0.05:
                _last[pid] = (used, now)
        for pid in [p for p in _last if p not in family]:
            del _last[pid]
        for part in parts.values():
            part["cpu"] = round(min(part["cpu"], 100.0), 1)
        return {"parts": [parts[k] for k in ("server", "tools", "ui")], "cores": cores}
