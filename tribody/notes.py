"""项目笔记：每个项目文件夹一份，跨对话保留。任务做完由模型更新，用户也可以直接改。

笔记存在数据目录里，不放进项目文件夹，免得混进用户的代码和 git 记录。
"""

from __future__ import annotations

import hashlib
import os
import time
from pathlib import Path

MAX = 8000  # 再长就不像笔记了，每次任务都要带上它


class Notes:
    def __init__(self, folder: Path):
        self.folder = folder

    def path(self, workspace: str) -> Path:
        key = os.path.normcase(str(Path(workspace).resolve()))
        return self.folder / f"{hashlib.sha1(key.encode('utf-8')).hexdigest()[:16]}.md"

    def read(self, workspace: str) -> str:
        try:
            return self.path(workspace).read_text(encoding="utf-8").strip()
        except OSError:
            return ""

    def write(self, workspace: str, text: str) -> None:
        """写入前留一份上一版，万一模型写坏了还能找回来。空内容等于删除。"""
        path, text = self.path(workspace), text.strip()[:MAX]
        if path.is_file():
            path.replace(path.with_suffix(".bak"))
        if text:
            self.folder.mkdir(parents=True, exist_ok=True)
            path.write_text(text + "\n", encoding="utf-8")

    def add_line(self, workspace: str, line: str) -> None:
        """不经过模型，直接在末尾记一行确实发生了的事（比如改动被应用了）。只在已经有笔记时才记。"""
        old = self.read(workspace)
        if old:
            self.path(workspace).write_text(f"{old}\n- {time.strftime('%m-%d')} {line}"[-MAX:] + "\n", encoding="utf-8")

    def info(self, workspace: str) -> dict:
        path = self.path(workspace)
        return {"text": self.read(workspace), "path": str(path), "at": path.stat().st_mtime if path.is_file() else 0}
