"""隔离工作区：所有写操作都发生在独立的 git worktree，用户点“应用”才回到原项目。

用户的文件夹不必是 git 仓库。不是的话（或者是，但 git 不肯认，比如文件夹是这台电脑上另一个账号建的），
星枢在自己的数据目录里替它保管一份版本记录，不往用户的文件夹里放任何东西。用户不需要知道 git 是什么。
"""

from __future__ import annotations

import hashlib
import os
import subprocess
import tempfile
from pathlib import Path

from .process import NO_WINDOW

IDENT = {
    "GIT_AUTHOR_NAME": "TriBody", "GIT_AUTHOR_EMAIL": "tribody@localhost",
    "GIT_COMMITTER_NAME": "TriBody", "GIT_COMMITTER_EMAIL": "tribody@localhost",
}


class GitError(RuntimeError):
    pass


# 星枢替“不是仓库的文件夹”保管版本记录的地方，由引擎在启动时填上。
SHADOWS: Path | None = None
# 没有 .gitignore 的普通文件夹里，这些通常又大又不该进快照。
SKIP = "node_modules/\n.venv/\nvenv/\n__pycache__/\n*.pyc\n.DS_Store\nThumbs.db\n"


def shadow_of(path: Path) -> Path | None:
    """这个文件夹的版本记录如果由星枢保管，返回保管的位置。"""
    if not SHADOWS:
        return None
    key = os.path.normcase(str(Path(path).resolve()))
    home = SHADOWS / hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
    return home if (home / "HEAD").is_file() else None


def adopt(path: Path) -> Path:
    """让一个文件夹能被隔离和还原，返回它的根。本来就是能用的仓库就用它自己的；否则由星枢另外保管一份记录。"""
    found = repo_root(path)
    if found:
        return found
    if not SHADOWS:
        raise GitError("这个文件夹还不是 git 仓库")
    path = Path(path).resolve()
    home = SHADOWS / hashlib.sha1(os.path.normcase(str(path)).encode("utf-8")).hexdigest()[:16]
    home.parent.mkdir(parents=True, exist_ok=True)
    git(home.parent, "init", "--bare", str(home))
    (home / "info").mkdir(exist_ok=True)
    (home / "info" / "exclude").write_text(SKIP, encoding="utf-8")
    (home / "workfolder.txt").write_text(str(path), encoding="utf-8")  # 给人看的：这份记录是哪个文件夹的
    return path


def git_bytes(cwd: Path, *args: str, stdin: bytes | None = None, env: dict | None = None) -> bytes:
    full = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C", **(env or {})}
    # 从别的 git 钩子里启动时，这些变量会把命令引到错误的仓库。
    for key in ("GIT_DIR", "GIT_WORK_TREE"):
        full.pop(key, None)
    home = shadow_of(cwd)
    if home:  # 这个文件夹的记录在星枢这边：明说记录在哪、文件在哪，git 就不会去文件夹里找，也不管文件夹是谁建的
        full.update(GIT_DIR=str(home), GIT_WORK_TREE=str(Path(cwd).resolve()))
    proc = subprocess.run(
        ["git", "-c", "core.quotepath=off", "-c", "core.longpaths=true", *args],
        cwd=str(cwd), input=stdin, capture_output=True, env=full, creationflags=NO_WINDOW,
    )
    if proc.returncode:
        detail = proc.stderr.decode("utf-8", errors="replace").strip()
        raise GitError(detail or f"git {args[0]} 失败（{proc.returncode}）")
    return proc.stdout


def git(cwd: Path, *args: str, **kw) -> str:
    return git_bytes(cwd, *args, **kw).decode("utf-8", errors="replace").strip()


def repo_root(path: Path) -> Path | None:
    if shadow_of(path):
        return Path(path).resolve()
    try:
        return Path(git(path, "rev-parse", "--show-toplevel"))
    except (GitError, OSError):
        return None


def head(path: Path) -> str | None:
    try:
        return git(path, "rev-parse", "--verify", "HEAD")
    except GitError:
        return None


def init_repo(path: Path, own: bool = False) -> None:
    """own：即使外层已经是仓库，也给这个文件夹建自己的。"""
    if not own and repo_root(path):
        raise GitError("这个文件夹已经在 git 仓库里了")
    git(path, "init")


def snapshot(root: Path) -> str:
    """把当前文件（含未提交、未跟踪的）存成一个提交，不碰用户的索引和分支。"""
    parent = head(root)
    with tempfile.TemporaryDirectory(prefix="tribody-") as tmp:
        env = {"GIT_INDEX_FILE": str(Path(tmp) / "index"), **IDENT}
        if parent:
            git(root, "read-tree", parent, env=env)
        git(root, "add", "-A", env=env)
        tree = git(root, "write-tree", env=env)
        args = ["commit-tree", tree, "-m", "tribody: snapshot"]
        if parent:
            args += ["-p", parent]
        return git(root, *args, env=env)


def add_worktree(root: Path, dest: Path, commit: str) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    git(root, "-c", f"core.hooksPath={os.devnull}", "worktree", "add", "--detach", str(dest), commit)


def remove_worktree(root: Path, dest: Path) -> None:
    if dest.exists():
        git(root, "worktree", "remove", "--force", "--force", str(dest))
    git(root, "worktree", "prune")


def commit_all(tree: Path, message: str) -> bool:
    """提交 worktree 里的改动；没有改动时返回 False。"""
    git(tree, "add", "-A")
    if not git(tree, "status", "--porcelain"):
        return False
    git(tree, "-c", f"core.hooksPath={os.devnull}", "-c", "commit.gpgsign=false",
        "commit", "--no-verify", "-m", message, env=IDENT)
    return True


def restore(tree: Path, commit: str) -> bool:
    """退回指定提交。返回 True 表示确实有东西被改动过。"""
    dirty = bool(git(tree, "status", "--porcelain")) or head(tree) != commit
    if dirty:
        git(tree, "reset", "--hard", commit)
        git(tree, "clean", "-fd")
    return dirty


def diff_bytes(tree: Path, base: str) -> bytes:
    return git_bytes(tree, "diff", "--binary", "--no-color", "--no-ext-diff", base, "HEAD")


def diff_text(tree: Path, base: str) -> str:
    return git_bytes(tree, "diff", "--no-color", "--no-ext-diff", base, "HEAD").decode("utf-8", errors="replace")


def diff_files(tree: Path, base: str) -> list[dict]:
    out = []
    raw = git(tree, "diff", "--numstat", "--no-renames", base, "HEAD")
    for line in raw.splitlines():
        added, removed, name = line.split("\t", 2)
        out.append({"file": name,
                    "added": None if added == "-" else int(added),
                    "removed": None if removed == "-" else int(removed)})
    return out


def apply_patch(root: Path, patch: bytes) -> None:
    """先整体检查再写入，冲突时原项目一个字节都不会变。"""
    git_bytes(root, "apply", "--check", "--whitespace=nowarn", "-", stdin=patch)
    git_bytes(root, "apply", "--whitespace=nowarn", "-", stdin=patch)


def make_branch(root: Path, name: str, commit: str) -> None:
    git(root, "branch", name, commit)
