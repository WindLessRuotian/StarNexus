"""三个 CLI 的适配器：拼参数、解析各自的事件流、统一成同一种结果。

提示词一律走标准输入，不进命令行：既避开 Windows 的长度限制，也避免 .cmd 转义问题。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .config import FROZEN, ROOT, helper
from .members import LABELS, MEMBERS  # 给人看的名字、各家的底细都在成员登记表里
from .process import NO_WINDOW, run_stream

API_KEYS = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY",
            "GEMINI_API_KEY", "GOOGLE_API_KEY")
READ_TOOLS = "Read,Grep,Glob,WebSearch,WebFetch"
WEB_TOOLS = "WebSearch,WebFetch"  # Claude 自带的上网工具。可写的步骤里也要明说放行，不然没人点头就一律被拒
# agy 没有“只读”开关，而且会默默忽略不认识的 --mode，落到自动放行编辑的 auto。
# 2026-12-26 实测：只有显式的拒绝规则能真正挡住写文件和跑命令。
AGY_READ_ONLY = json.dumps({"permissions": {"deny": ["write_file(*)", "command(*)", "mcp(*)"]}})
IMAGES = (".png", ".jpg", ".jpeg", ".gif", ".webp")
# 操作浏览器的那一步：照样不许写文件和跑命令，工具只放行星枢自己的这一组。
# 实测只有“服务名/*”这种写法管用，“服务名*”“服务名:*”都不行。
AGY_BROWSE = json.dumps({"permissions": {"deny": ["write_file(*)", "command(*)"], "allow": ["mcp(xs_browser/*)"]}})
TOOLS = "xs_browser"    # 操作内置浏览器的工具服务，三家都叫这个名字
PLUGINS = "xs_plugins"  # 转接用户装的插件的工具服务
WEB = "xs_web"          # 读公开网页的工具服务，只给自己打不开指定网址的那一家（Gemini）


def tool_server(kind: str = "browser-mcp") -> tuple[list[str], dict[str, str]]:
    """工具服务怎么启动。源码运行时它是在别的目录里被命令行拉起的，得告诉它星枢的代码在哪。"""
    return helper(kind), ({} if FROZEN else {"PYTHONPATH": str(ROOT)})

Progress = Callable[[str, str], None]  # (tool|text, 内容)


@dataclass
class Result:
    ok: bool
    text: str = ""
    data: Any = None
    session: str | None = None
    status: str = "ok"  # ok | quota | auth | missing | hang | timeout | cancelled | error
    error: str = ""
    seconds: float = 0.0
    tokens_in: int = 0
    tokens_out: int = 0
    resets_at: float | None = None
    quota: list[dict] = field(default_factory=list)
    streamed: str = ""


_AUTH = re.compile(r"not logged in|please run /login|authentication[ _](required|failed|error)|unauthorized|"
                   r"\b401\b|sign in again|login required|invalid.{0,20}(credential|token)|token.{0,20}expired|"
                   r"not eligible|codex login", re.I)
_QUOTA = re.compile(r"(hit|reached|exceeded).{0,40}limit|usage limit|rate.?limit|quota|\b429\b|"
                    r"resource.?exhausted|too many requests|out of (extra )?usage", re.I)


def classify(message: str) -> str:
    if _AUTH.search(message):
        return "auth"
    return "quota" if _QUOTA.search(message) else "error"


def extract_json(text: str) -> Any:
    """模型没按结构化通道返回时，从正文里找出第一个完整的 JSON 对象。"""
    decoder = json.JSONDecoder()
    for match in re.finditer(r"\{", text or ""):
        try:
            value, _ = decoder.raw_decode(text[match.start():])
        except ValueError:
            continue
        if isinstance(value, dict):
            return value
    return None


_VERBS = {"Read": "读", "view_file": "读", "read_file": "读", "Grep": "搜索", "grep_search": "搜索", "Glob": "找文件", "find_by_name": "找文件",
          "list_dir": "看目录", "Edit": "修改", "Write": "写", "MultiEdit": "修改", "write_to_file": "写", "replace_file_content": "修改",
          "multi_replace_file_content": "修改", "Bash": "运行", "PowerShell": "运行", "run_command": "运行", "WebSearch": "搜网页", "search_web": "搜网页",
          "WebFetch": "读网页", "read_url_content": "读网页", "invoke_subagent": "派子任务", "Task": "派子任务", "Agent": "派子任务",
          # 千问命令行的工具名
          "write_file": "写", "edit": "修改", "notebook_edit": "修改", "read_many_files": "读", "glob": "找文件", "list_directory": "看目录",
          "run_shell_command": "运行", "web_fetch": "读网页", "web_search": "搜网页", "agent": "派子任务", "task": "派子任务"}


def tool_line(name: str, params: dict[str, Any]) -> str:
    """把各家的工具调用写成人能看懂的一行，长路径只留最后两段。"""
    if name == "call_mcp_tool" and params.get("ServerName") == WEB and isinstance(params.get("Arguments"), dict):  # Gemini 用星枢给的工具读网页
        if params.get("ToolName") == "web_save":  # 下载成没成由星枢自己记一行，这里不重复
            return ""
        return f"读网页 {str(params['Arguments'].get('url') or '')[:120]}".strip()
    keys = {k.lower().replace("_", ""): v for k, v in params.items() if isinstance(v, str) and v.strip()}
    nums = {k.lower().replace("_", ""): v for k, v in params.items() if isinstance(v, int) and not isinstance(v, bool)}
    short = lambda p: "/".join(re.split(r"[\\/]+", p.rstrip("\\/"))[-2:]) if re.match(r"^([A-Za-z]:[\\/]|/)", p) else p
    verb = _VERBS.get(name, name)
    # 搜索要把搜的词写出来：在同一个文件里先后搜几个不同的词很常见，只写文件名的话，看上去像同一件事做了好几遍。
    what = next((keys[k] for k in ("pattern", "query") if k in keys), "").strip().split("\n")[0] if verb in ("搜索", "找文件") else ""
    if what:
        where = next((keys[k] for k in ("path", "searchpath", "searchdirectory", "directorypath") if k in keys), "").strip()
        return f"{verb} “{what[:100]}”" + (f" · {short(where)[:80]}" if where else "")
    # 大文件是分段读的：读到第几行也写出来，不然同一个文件名会连着出现好几次。
    start, count, end = nums.get("offset") or nums.get("startline"), nums.get("limit"), nums.get("endline")
    part = (f"（第 {start}–{end or start + count - 1} 行）" if start and (end or count) else f"（第 {start} 行起）" if start else f"（前 {count} 行）" if count else "") if verb == "读" else ""
    detail = next((keys[k] for k in ("filepath", "absolutepath", "targetfile", "path", "directorypath", "commandline", "command", "pattern", "query",
                                     "searchpath", "searchdirectory", "url", "description") if k in keys), "").strip().split("\n")[0]
    if re.match(r"^([A-Za-z]:[\\/]|/)", detail) and " " not in name:
        detail = "/".join(re.split(r"[\\/]+", detail.rstrip("\\/"))[-2:])
    return f"{verb} {detail[:160]}{part}".strip()


def parse_reset(text: str, now: datetime | None = None) -> float | None:
    """读懂 Claude Code 写的重置时间：“Dec 26, 4:30pm (Europe/Amsterdam)”“Jan 1, 2027, 9pm”“4:30pm”。"""
    match = re.match(r"\s*(?:([A-Z][a-z]{2}) (\d{1,2}), )?(?:(\d{4}), )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([\w/+\-]+)\))?", text)
    if not match:
        return None
    month, day, year, hour, minute, half, zone = match.groups()
    tz = None
    if zone:
        try:
            tz = ZoneInfo(zone)
        except (ZoneInfoNotFoundError, ValueError):
            pass  # Windows 上可能没有时区库；CLI 写的本来就是本机时区
    now = now.astimezone(tz) if now else datetime.now().astimezone(tz)
    try:
        when = now.replace(hour=int(hour) % 12 + (12 if half == "pm" else 0), minute=int(minute or 0), second=0, microsecond=0)
        if month:
            when = when.replace(year=int(year or now.year), month=_MONTHS.index(month) + 1, day=int(day))
            if not year and when < now - timedelta(days=2):  # 没写年份又早已过去，说的是明年
                when = when.replace(year=now.year + 1)
        elif when < now:
            when += timedelta(days=1)
    except ValueError:
        return None
    return when.timestamp()


def _num(value: Any) -> int:
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


class Body:
    name = ""
    exe = ""
    read_hint = ""  # 只读时补充的说明
    pieces = False  # 它的文字是一小段一小段来的，显示时要接起来
    hint = ""       # 不管只读还是可写都补充的说明
    # 这一步能下载时告诉它怎么下；不说的话它会先去试 curl，被拒了才回头。
    save_hint = "\n\n（要把网上的文件下载下来：用 xs_web 的 web_save，给它网址就行。星枢会先问用户同不同意，文件存进当前目录的 downloads 文件夹，只保存不运行。不要用命令去下载。）"

    def __init__(self, cfg: dict[str, Any], pass_api_keys: bool = False):
        self.cfg = cfg
        self.pass_api_keys = pass_api_keys
        self.folders: list[Path] = []  # 附件所在的文件夹，只放行这几个
        self.home: Path | None = None  # 这一家在这个项目里自己的文件夹（engine._member 指定）。会自己存会话和记忆的命令行用得上
        self.images: list[Path] = []
        # 这一步允许操作内置浏览器时，这里是工具服务要的地址和口令（见 browser.py）。
        # 三家 2026-12-26 都实测过：后台模式下能调到工具，各自要的写法不一样，见各自的 args。
        self.browser: dict[str, str] | None = None
        self.web: dict[str, str] | None = None  # 这一步能下载文件时：星枢的地址和这一步专用的口令
        # 这一步能用插件时，这里是转接服务要的地址和口令（见 plugins.py）。
        self.plugins: dict[str, str] | None = None

    # —— 找程序 ——
    def known_paths(self) -> list[Path]:
        return []

    def shim_targets(self) -> list[str]:
        """npm 的 .cmd 外壳背后真正的程序，相对 .cmd 所在目录。"""
        return []

    def command(self) -> list[str] | None:
        # 演练模式和测试用的替身；是列表，只能由代码传入，配置文件里写不了。
        if isinstance(self.cfg.get("command"), list):
            return list(self.cfg["command"])
        custom = self.cfg.get("bin")
        found = custom if custom else shutil.which(self.exe)
        if found and not Path(found).is_absolute():
            found = shutil.which(found)
        if not found:
            found = next((str(p) for p in self.known_paths() if p.is_file()), None)
        if not found or not Path(found).is_file():
            return None
        path = Path(found)
        if path.suffix.lower() in (".cmd", ".bat", ".ps1") or (os.name == "nt" and not path.suffix):
            for rel in self.shim_targets():
                target = path.parent / rel
                if target.is_file():
                    if target.suffix == ".js":
                        node = shutil.which("node")
                        return [node, str(target)] if node else None
                    return [str(target)]
            if path.suffix.lower() == ".ps1":
                return None
        return [str(path)]

    def env(self) -> dict[str, str]:
        env = dict(os.environ)
        for key in list(env):
            # 从 Claude 桌面端里启动星枢时，会带上宿主会话的变量，CLI 会误以为自己是子会话。
            if key.startswith("CLAUDE_CODE_") or key in ("CLAUDECODE", "ANTHROPIC_BASE_URL"):
                env.pop(key)
        if not self.pass_api_keys:
            for key in API_KEYS:
                env.pop(key, None)
        env["PYTHONUTF8"] = "1"
        env.update(self.browser or {})
        env.update(self.web or {})
        env.update(self.plugins or {})
        return env

    def servers(self) -> list[tuple[str, list[str], dict[str, str], dict[str, str]]]:
        """这一步要挂的工具服务：(名字, 启动命令, 固定的环境变量, 这一步专用的地址和口令)。"""
        out = []
        for name, kind, step in ((TOOLS, "browser-mcp", self.browser), (PLUGINS, "plugins-mcp", self.plugins), (WEB, "web-mcp", self.web)):
            if step:
                out.append((name, *tool_server(kind), step))
        return out

    def attach(self, scratch: Path) -> None:
        """开跑前把工具服务挂上；怎么挂由各家自己定。"""

    def detach(self) -> None:
        """跑完收尾。"""

    def _query(self, *args: str, timeout: float = 30) -> subprocess.CompletedProcess | None:
        cmd = self.command()
        if not cmd:
            return None
        try:
            return subprocess.run([*cmd, *args], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                                  encoding="utf-8", errors="replace", timeout=timeout,
                                  env=self.env(), creationflags=NO_WINDOW)
        except (subprocess.TimeoutExpired, OSError):
            return None

    # —— 子类实现 ——
    def args(self, write: bool, model: str, session: str | None, schema_file: Path | None) -> list[str]:
        raise NotImplementedError

    def stdin(self, prompt: str) -> str:
        return prompt

    def on_event(self, ev: dict, out: Result, progress: Progress) -> None:
        raise NotImplementedError

    def login_state(self) -> bool | None:
        """True 已登录，False 未登录，None 无法判断。"""
        return None

    def read_quota(self, session: str | None = None) -> list[dict]:
        return []

    # —— 统一执行 ——
    def run(self, prompt: str, cwd: Path, *, write: bool, light: bool = False, session: str | None = None,
            schema: dict | None = None, cancel: threading.Event, progress: Progress,
            total_timeout: float, scratch: Path) -> Result:
        cmd = self.command()
        if not cmd:
            return Result(False, status="missing", error=f"没找到 {self.exe} 程序")
        schema_file = None
        if schema:
            scratch.mkdir(parents=True, exist_ok=True)
            schema_file = scratch / f"schema-{time.time_ns()}.json"
            schema_file.write_text(json.dumps(schema, ensure_ascii=False), encoding="utf-8")
        model = (self.cfg.get("light_model") if light else "") or self.cfg.get("model") or ""
        out = Result(False, status="error")
        noise: list[str] = []

        def on_line(line: str) -> None:
            if not line.strip():
                return
            try:
                ev = json.loads(line)
            except ValueError:
                noise.append(line[:500])
                del noise[:-20]
                return
            if isinstance(ev, dict):
                self.on_event(ev, out, progress)

        try:
            if self.servers():
                self.attach(scratch)
            proc = run_stream([*cmd, *self.args(write, model, session, schema_file)], cwd, self.stdin(prompt + self.hint + (self.save_hint if self.web else "") + ("" if write else self.read_hint)),
                              on_line, self.env(), cancel, float(self.cfg["idle_timeout_s"]), total_timeout)
        except OSError as exc:
            return Result(False, status="error", error=f"启动失败：{exc}")
        finally:
            self.detach()
            if schema_file:
                schema_file.unlink(missing_ok=True)
        out.seconds = proc.seconds

        if proc.ended == "cancelled":
            out.ok, out.status, out.error = False, "cancelled", "已取消"
        elif out.ok and proc.ended == "exit" and proc.code in (0, None):
            out.status = "ok"
        elif proc.ended == "idle":
            out.ok, out.status = False, "hang"
            out.error = f"{self.cfg['idle_timeout_s']} 秒没有任何输出，已终止"
        elif proc.ended == "timeout":
            out.ok, out.status, out.error = False, "timeout", "超过单步时限，已终止"
        else:
            out.ok = False
            out.error = (out.error or proc.stderr or "\n".join(noise) or f"退出码 {proc.code}，没有返回结果").strip()[-1500:]
            if out.status not in ("quota", "auth"):
                out.status = classify(out.error)
        if out.ok and schema and not isinstance(out.data, dict):
            out.data = extract_json(out.text)
            if out.data is None:
                out.ok, out.status, out.error = False, "error", "没有按要求返回结构化结果"
        return out


class Claude(Body):
    name, exe = "claude", "claude"

    @property
    def hint(self) -> str:
        """没开“允许它自己运行命令”时，它上网总爱先试 curl，被拒了才换自带的工具，白花几秒。"""
        return "" if self.cfg.get("allow_commands") else "\n\n（要上网查东西：用 WebSearch 搜索、用 WebFetch 读网页。不要用 curl 之类的命令去联网，那样会被拒。）"
    def known_paths(self) -> list[Path]:
        return [Path.home() / ".local/bin/claude.exe", Path.home() / ".local/bin/claude"]

    def shim_targets(self) -> list[str]:
        return ["node_modules/@anthropic-ai/claude-code/bin/claude.exe",
                "node_modules/@anthropic-ai/claude-code/cli.js"]

    _spec: Path | None = None

    def attach(self, scratch):
        scratch.mkdir(parents=True, exist_ok=True)
        self._spec = scratch / f"tools-{time.time_ns()}.json"
        self._spec.write_text(json.dumps({"mcpServers": {name: {"command": cmd[0], "args": cmd[1:], "env": {**extra, **step}} for name, cmd, extra, step in self.servers()}}), encoding="utf-8")

    def detach(self):
        if self._spec:
            self._spec.unlink(missing_ok=True)  # 里面有这一步的口令
            self._spec = None

    def args(self, write, model, session, schema_file):
        args, ours = ["-p", "--output-format", "stream-json", "--verbose", "--strict-mcp-config"], [f"mcp__{name}" for name, *_ in self.servers()]
        if ours and self._spec:
            args += ["--mcp-config", str(self._spec)]
        for folder in self.folders:
            args += ["--add-dir", str(folder)]
        args += ["--permission-prompts", "none"]
        if write:
            # 搜索和读网页在可写的步骤里也放行：用户单独 @ 它时走的就是这一步（2026-12-27 实测：不放行的话它联网全被拒）。
            args += ["--permission-mode", "auto" if self.cfg.get("allow_commands") else "acceptEdits", "--allowedTools", ",".join([WEB_TOOLS, *ours])]
        else:
            args += ["--tools", READ_TOOLS, "--allowedTools", ",".join([READ_TOOLS, *ours])]
        if model:
            args += ["--model", model]
        if self.cfg.get("effort"):
            args += ["--effort", self.cfg["effort"]]
        if schema_file:
            args += ["--json-schema", schema_file.read_text(encoding="utf-8")]
        if session:
            args += ["--resume", session]
        return args

    def on_event(self, ev, out, progress):
        kind = ev.get("type")
        out.session = ev.get("session_id") or out.session
        if kind == "assistant" and not ev.get("parent_tool_use_id"):
            for block in (ev.get("message") or {}).get("content") or []:
                if block.get("type") == "text":
                    progress("text", block.get("text", ""))
                elif block.get("type") == "tool_use":
                    if block.get("name") != "StructuredOutput":
                        progress("tool", tool_line(str(block.get("name") or ""), block.get("input") or {}))
        elif kind == "rate_limit_event":
            info = ev.get("rate_limit_info") or {}
            if info.get("status") == "rejected":
                out.status, out.resets_at = "quota", info.get("resetsAt")
        elif kind == "result":
            usage = ev.get("usage") or {}
            out.tokens_in = sum(_num(usage.get(k)) for k in
                                ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
            out.tokens_out = _num(usage.get("output_tokens"))
            out.text = str(ev.get("result") or "")
            out.data = ev.get("structured_output")
            out.ok = ev.get("subtype") == "success" and not ev.get("is_error")
            if not out.ok:
                out.error = out.text or "; ".join(map(str, ev.get("errors") or [])) or str(ev.get("subtype"))

    def login_state(self):
        res = self._query("auth", "status")
        info = extract_json(res.stdout) if res else None
        return info.get("loggedIn") if info else None

    def read_quota(self, session=None):
        """/usage 是 Claude Code 自带的查询，不调用模型，也不消耗额度。"""
        res = self._query("-p", "/usage", "--output-format", "json")
        info = extract_json(res.stdout) if res else None
        out = []
        for line in str((info or {}).get("result") or "").splitlines():
            match = re.match(r"Current (session|week)(?: \(([^)]+)\))?:\s*([\d.]+)% used(?:.*?resets (.+))?", line.strip())
            if match:
                span = "5h" if match[1] == "session" else "weekly"
                only = f" · {match[2]}" if match[2] and match[2].lower() != "all models" else ""
                out.append({"window": span + only, "left_pct": round(max(0, 100 - float(match[3])), 1), "resets_at": parse_reset(match[4] or "")})
        return out


class Codex(Body):
    name, exe = "gpt", "codex"

    def known_paths(self) -> list[Path]:
        local = os.environ.get("LOCALAPPDATA")
        return [Path(local) / "Programs/OpenAI/Codex/bin/codex.exe"] if local else []

    def shim_targets(self) -> list[str]:
        return ["node_modules/@openai/codex/bin/codex.js"]

    def args(self, write, model, session, schema_file):
        # -i 可以接多个值，后面必须紧跟别的开关，否则会吞掉子命令。
        images = [x for p in self.images for x in ("-i", str(p))]
        tools = []
        lit = lambda s: json.dumps(s, ensure_ascii=False)  # JSON 字符串的写法正好也是合法的 TOML 字符串
        for name, cmd, extra, step in self.servers():
            env = ",".join(f"{k}={lit(v)}" for k, v in {**extra, **step}.items())
            for key, value in (("command", lit(cmd[0])), ("args", "[" + ",".join(map(lit, cmd[1:])) + "]"), ("env", "{" + env + "}"),
                               ("default_tools_approval_mode", '"approve"'), ("tool_timeout_sec", "420")):  # 等用户点头最多两分钟，下载再加三分钟
                tools += ["-c", f"mcp_servers.{name}.{key}={value}"]
        # 联网搜索默认只查缓存，打不开指定的网页；live 才是实时的（2026-12-27 实测：不加时查不到刚发布的版本，加了能查到）。
        args = ["exec", *tools, *images, "--json", "--skip-git-repo-check", "--web-search", "live", "--sandbox", "workspace-write" if write else "read-only"]
        if os.name == "nt":
            # 没选沙箱时，Codex 在 Windows 上会悄悄把可写降成只读，连读文件的命令也会被拒。
            args += ["-c", "features.prefer_mxc=true"]
        if write and self.cfg.get("allow_commands") is True:  # 设置里打开了“允许它的命令直接联网”
            args += ["-c", "sandbox_workspace_write.network_access=true"]
        if model:
            args += ["--model", model]
        if self.cfg.get("effort"):
            args += ["-c", f"model_reasoning_effort={self.cfg['effort']}"]
        if schema_file:
            args += ["--output-schema", str(schema_file)]
        return args + (["resume", session, "-"] if session else ["-"])

    def on_event(self, ev, out, progress):
        kind = ev.get("type")
        if kind == "thread.started":
            out.session = ev.get("thread_id")
        elif kind in ("item.started", "item.completed"):
            item = ev.get("item") or {}
            what = item.get("type")
            if what == "agent_message" and kind == "item.completed":
                out.text = str(item.get("text") or "")
                progress("text", out.text)
            elif what == "command_execution" and kind == "item.started":
                progress("tool", f"运行 {item.get('command', '')}")
            elif what == "file_change" and kind == "item.completed":
                names = [str(c.get("path", "")) for c in item.get("changes") or [] if isinstance(c, dict)]
                progress("tool", "修改 " + ", ".join(names))
            elif what == "web_search" and kind == "item.completed":
                progress("tool", f"搜索 {item.get('query', '')}")
        elif kind == "turn.completed":
            usage = ev.get("usage") or {}
            out.tokens_in, out.tokens_out = _num(usage.get("input_tokens")), _num(usage.get("output_tokens"))
            out.ok = True
        elif kind in ("turn.failed", "error"):
            err = ev.get("error")
            out.error = str((err or {}).get("message") if isinstance(err, dict) else ev.get("message") or err or "")
            if kind == "turn.failed":
                out.ok = False

    def login_state(self):
        res = self._query("login", "status")
        return None if res is None else res.returncode == 0

    def read_quota(self, session=None):
        """exec 的事件流不含额度；Codex 自己的会话记录里有，只取其中的百分比和重置时间。"""
        if not session or not re.fullmatch(r"[0-9a-fA-F-]{8,64}", session):
            return []
        home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        found = next(iter((home / "sessions").glob(f"*/*/*/*{session}.jsonl")), None)
        limits = None
        if found:
            with found.open(encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if '"rate_limits"' in line:
                        try:
                            limits = (json.loads(line).get("payload") or {}).get("rate_limits") or limits
                        except ValueError:
                            continue
        out = []
        for key in ("primary", "secondary"):
            win = (limits or {}).get(key)
            if isinstance(win, dict) and isinstance(win.get("used_percent"), (int, float)):
                mins = _num(win.get("window_minutes"))
                label = "" if not mins else f"{mins // 1440} 天" if mins >= 1440 else f"{mins // 60} 小时"
                out.append({"window": label, "left_pct": round(max(0, 100 - win["used_percent"]), 1),
                            "resets_at": win.get("resets_at")})
        return out


class Gemini(Body):
    """走 Antigravity CLI（agy）。Gemini CLI 的个人账号登录已于 2026-06-18 停用。"""

    pieces = True
    name, exe = "gemini", "agy"
    # 不说清楚的话，它会反复尝试用命令列目录，被拒后再派子任务，白花半分钟。
    read_hint = "\n\n（当前不能运行命令，也不要派子任务。看文件请直接用 list_dir、find_by_name、grep_search 和 view_file。）"
    # 它自己只有搜索，打不开指定的网址；不说清楚的话会去试浏览器工具和 curl，被拒后空手而归。
    web_hint = "\n\n（要上网查东西：search_web 用来搜索；要看某个网址上到底写了什么，用 xs_web 的 web_read 直接读那个网址。不要为了上网去运行命令。）"

    @property
    def hint(self) -> str:
        return self.web_hint if self._web() else ""

    def known_paths(self) -> list[Path]:
        local = os.environ.get("LOCALAPPDATA")
        return ([Path(local) / "agy/bin/agy.exe"] if local else []) + [Path.home() / ".local/bin/agy"]

    def _web(self) -> bool:
        """给不给“读网页”这个工具：真的 agy 才给，演练用的替身不用。"""
        return not self.cfg.get("command")

    def servers(self):
        out = super().servers()  # 这一步能下载时，上面已经带着口令挂过了，不重复
        return out + ([(WEB, *tool_server("web-mcp"), {})] if self._web() and not self.web else [])

    def args(self, write, model, session, schema_file):
        """agy 没人可问时，碰到一个需要用户点头的动作就直接结束、一个字都不输出（2026-12-27 实测）。
        所以每样东西都要写明放行还是拒绝：明说拒绝的，它会收到一句“不行”然后换别的办法，不会整轮白跑。"""
        args, ours = ["--input-format", "stream-json", "--output-format", "stream-json", "--sandbox"], [f"mcp({name}/*)" for name, *_ in self.servers()]
        # 工具服务登记在 agy 的全局设置里，这一步没挂的那几组它也看得见：明说不给。全都没挂时，连用户自己另装的也一并不给。
        shut = [f"mcp({name}/*)" for name in (TOOLS, PLUGINS, WEB) if f"mcp({name}/*)" not in ours] if ours else ["mcp(*)"]
        if write:  # 写代码的那一步：照常放行编辑；命令按设置来
            run = self.cfg.get("allow_commands") is True
            args += ["--mode", "accept-edits", "--settings", json.dumps({"permissions": {"deny": shut + ([] if run else ["command(*)"]), "allow": ours + (["command(*)"] if run else [])}})]
        else:
            args += ["--settings", json.dumps({"permissions": {"deny": ["write_file(*)", "command(*)", *shut], "allow": ours}})]
        for folder in self.folders:
            args += ["--add-dir", str(folder)]
        if model:
            args += ["--model", model]
        if self.cfg.get("effort"):
            args += ["--effort", self.cfg["effort"]]
        if schema_file:
            args += ["--json-schema", str(schema_file)]
        if session:
            args += ["--conversation", session]
        return args

    def attach(self, scratch):
        """agy 的工具服务只能登记在它的全局设置里；这一步的地址和口令靠进程环境传下去。已经登记好就不重复。"""
        try:
            known = json.loads((Path.home() / ".gemini/config/mcp_config.json").read_text(encoding="utf-8"))["mcpServers"]
        except (OSError, ValueError, KeyError, TypeError):
            known = {}
        for name, cmd, extra, _ in self.servers():
            have = known.get(name) if isinstance(known, dict) else None
            if isinstance(have, dict) and (have.get("command"), have.get("args"), have.get("env") or {}, bool(have.get("disabled"))) == (cmd[0], cmd[1:], extra, False):
                continue
            self._query("mcp", "add", *[x for k, v in extra.items() for x in ("--env", f"{k}={v}")], name, "--", *cmd)

    def forget_tools(self) -> None:
        """把登记的工具服务撤掉，免得用户自己用 agy 时看到一组用不了的工具。"""
        for name in (TOOLS, PLUGINS, WEB):
            self._query("mcp", "remove", name)

    def stdin(self, prompt):
        return json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False) + "\n"

    def on_event(self, ev, out, progress):
        kind = ev.get("event")
        out.session = ev.get("conversation_id") or out.session
        if kind == "step_update":
            step = ev.get("step_update") or {}
            if step.get("step_type") == "agent_response":
                if step.get("text_delta"):
                    out.streamed += step["text_delta"]
                    progress("text", step["text_delta"])
            elif step.get("state") == "DONE" and step.get("tool_name"):
                line = tool_line(str(step["tool_name"]), (step.get("tool_info") or {}).get("parameters") or {})
                if line:
                    progress("tool", line)
        elif kind == "result":
            res = ev.get("result") or {}
            usage = res.get("usage") or {}
            out.session = res.get("conversation_id") or out.session
            out.tokens_in, out.tokens_out = _num(usage.get("input_tokens")), _num(usage.get("output_tokens"))
            # agy 有时在最终结果里漏掉正文，用前面逐段收到的补上。
            out.text = str(res.get("response") or "").strip() or out.streamed
            out.data = res.get("structured_output")
            out.ok = res.get("status") == "SUCCESS" and bool(out.text.strip() or out.data)
            if not out.ok:
                out.error = str(res.get("error") or f"状态 {res.get('status')}，没有内容")
                denied = [str(d.get("display_name") or d.get("action") or "") for d in res.get("denied_actions") or [] if isinstance(d, dict)]
                if denied and not res.get("error"):  # 想用一样这一步没放行的东西，agy 就此结束了
                    out.denied = [d for d in denied if d]
                    out.error = f"它想用「{'、'.join(out.denied)}」，这一步没有放行，命令行就此结束，没有给出回答"

    def run(self, prompt, cwd, *, write, light=False, session=None, schema=None, cancel, progress, total_timeout, scratch):
        """被拒了一个动作就空手结束的那种情况，接着同一段对话再问一次：告诉它那样东西用不了，换别的办法把事做完。只补这一次。"""
        first = super().run(prompt, cwd, write=write, light=light, session=session, schema=schema, cancel=cancel, progress=progress, total_timeout=total_timeout, scratch=scratch)
        denied = getattr(first, "denied", None)
        if first.ok or not denied or not first.session or cancel.is_set():
            return first
        again = (f"你刚才想用「{'、'.join(denied)}」，这一步不能用，已经替你拒绝了。不要再试它，换别的办法把刚才那件事做完，然后直接给出最终的回答；"
                 "实在做不了，就照实说卡在哪一步。")
        second = super().run(again, cwd, write=write, light=light, session=first.session, schema=schema, cancel=cancel, progress=progress, total_timeout=total_timeout, scratch=scratch)
        second.seconds += first.seconds
        second.tokens_in, second.tokens_out = second.tokens_in + first.tokens_in, second.tokens_out + first.tokens_out
        return second

    pool = "gemini"  # 只看自己那一份额度

    def _usage(self) -> list[dict] | None:
        res = self._query("usage", "--json")
        try:
            groups = json.loads(res.stdout)["command"]["data"]["groups"] if res and res.returncode == 0 else None
        except (ValueError, KeyError, TypeError):
            return None
        if not isinstance(groups, list):
            return None
        out = []
        for group in groups:
            for bucket in (group.get("buckets") or []) if isinstance(group, dict) else []:
                left = bucket.get("remaining_fraction")
                ident = f"{bucket.get('id', '')} {group.get('name', '')}".lower()
                if self.pool not in ident or not isinstance(left, (int, float)):
                    continue
                resets = None
                try:
                    resets = datetime.fromisoformat(str(bucket.get("reset_time")).replace("Z", "+00:00")).timestamp()
                except ValueError:
                    pass
                out.append({"window": str(bucket.get("window") or ""), "left_pct": round(left * 100, 1), "resets_at": resets})
        return out

    def login_state(self):
        return True if self._usage() is not None else None

    def read_quota(self, session=None):
        return self._usage() or []


class AgyClaude(Gemini):
    """反重力自带的 Claude：同一个 agy 程序，换模型，额度是单独的一份。"""

    name = "claude"
    pool = "claude"


def _qwen_catalog() -> dict[str, str]:
    """千问命令行的设置里登记了哪些型号：型号的编号 → 它用的那个 key 叫什么名字。
    只读编号和 key 的名字（比如 SOME_PLAN_API_KEY）；key 本身存在同一个文件的 env 里，那一项不读。"""
    path = Path(os.environ.get("QWEN_HOME") or Path.home() / ".qwen") / "settings.json"
    try:
        groups = json.loads(path.read_text(encoding="utf-8")).get("modelProviders") or {}
        found: dict[str, str] = {}
        for items in groups.values():
            for m in items:
                found.setdefault(str(m["id"]), str(m.get("envKey") or ""))
        return found
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {}


def qwen_models(name: str = "") -> list[str]:
    """千问命令行现在的登录方式里有哪些型号；给了成员的名字，就只要归它的那些（见 members.Member.family）。"""
    catalog = _qwen_catalog()
    found = list(catalog)
    if not name:
        return found
    mine, taken = MEMBERS[name].family, tuple(p for m in MEMBERS.values() if m.id != name and (m.shares or m.id) == (MEMBERS[name].shares or name) for p in m.family)
    if not mine:
        return [x for x in found if not x.lower().startswith(taken)]
    own = [x for x in found if x.lower().startswith(mine)]
    # 同一家的型号可能有两个来路：千问的套餐里带的，和用户另外填了它自己的 key 加进来的。
    # 自己的 key 排前面：用户特意去加，就是想花自己那份（比如 DeepSeek 账户里的余额），没另选型号时默认用它。
    plan = qwen_plan_key()
    return sorted(own, key=lambda x: catalog[x] == plan) if plan else own


def qwen_plan_key() -> str:
    """千问自己的型号用的是哪个 key（只是 key 的名字）。套餐里带的别家型号用的也是它。"""
    catalog = _qwen_catalog()
    return next((catalog[x] for x in qwen_models("qwen") if catalog.get(x)), "")


def qwen_wallet(name: str) -> str:
    """这一家的型号用的是哪个 key（只是 key 的名字）。用同一个 key 的几家花的是同一份额度。查不到返回空。"""
    catalog = _qwen_catalog()
    return next((catalog[model] for model in qwen_models(name) if catalog.get(model)), "")


def wallet_mates(name: str) -> list[str]:
    """和这一家花同一份额度的别的成员。借同一个命令行的几家，用的 key 相同才算同一份（千问套餐里带的 DeepSeek、智谱）；
    另外填了自己的 key 的（Kimi）各算各的。从千问的设置里查不出来时，按成员登记表里写的来。"""
    def key(b: str) -> str:
        cls = CLASSES.get(b)
        live = qwen_wallet(b) if cls and issubclass(cls, Qwen) else ""
        return live or MEMBERS[b].wallet or MEMBERS[b].shares or b

    root = MEMBERS[name].shares or name
    return [b for b in MEMBERS if b != name and (MEMBERS[b].shares or b) == root and key(b) == key(name)]


class Qwen(Claude):
    """千问的命令行（Qwen Code）。2026-12-27 用 0.32.0 实测过，下面每一条都是试出来的：
    - 逐行输出的 JSON 和 Claude Code 是同一种写法（init / assistant 里的 text、tool_use / result），所以解析沿用 Claude 那一套。
    - 权限三档：plan 只读（没有写文件和跑命令的工具）；auto-edit 能改文件，跑命令的工具是关着的；yolo 全部放行。
    - --resume 加会话编号能接着上一次说；--json-schema 能要结构化的结果；--mcp-config 能在这一次运行里挂上工具服务。
    - 它没有登录、退出、查登录状态、查额度的命令。没登录时退出码是 1，result 里 is_error 为真，原因写在 error.message 里。
    - 它会自己存会话记录，还会自己记“长期记忆”。QWEN_RUNTIME_DIR 指到哪，这两样就存到哪；登录和设置不跟着走。
      所以星枢给每一家、每个项目各指一个文件夹（engine._member）：共用这个命令行的几家互相接不到对方的会话，
      也不和用户自己平时用千问留下的东西混在一起。实测：换一个文件夹去接别家的会话，它直接报“找不到这个会话”。
    - “长期记忆”星枢给它关掉了（见 _quiet_settings）：它每答完一轮要再调一次模型来整理，调完才退出，又慢又多花额度。
    - 用 --model 可以指定登录方式里的任何一个型号，包括套餐里带的别家型号。"""

    pieces = True
    _streamed = False
    name, exe = "qwen", "qwen"
    hint = ""
    QUIET = ("structured_output", "tool_search", "get_goal", "update_goal", "todo_write")  # 它自己内部用的工具，不算干了什么活，不往步骤里写

    def known_paths(self) -> list[Path]:
        local = os.environ.get("LOCALAPPDATA")  # 官方安装脚本装到这里；刚装完时本进程的 PATH 里还没有它
        return [Path(local) / "qwen-code/bin/qwen.cmd"] if local else []

    def shim_targets(self) -> list[str]:
        return []

    def command(self) -> list[str] | None:
        cmd = super().command()
        if not cmd or isinstance(self.cfg.get("command"), list) or Path(cmd[0]).suffix.lower() not in (".cmd", ".bat"):
            return cmd
        # 官方安装的 qwen.cmd 只是转两道手，真正的程序是它自带的 node 加一个脚本。直接启动那个：
        # 经 .cmd 转手的话，带空格、& 这类字符的路径参数会被 cmd.exe 拆坏。
        here = Path(cmd[0]).resolve().parent.parent
        for root in (here / "qwen-code", here):
            node, entry = root / "node/node.exe", root / "lib/cli-entry.js"
            if node.is_file() and entry.is_file():
                return [str(node), str(entry)]
        return cmd

    def env(self) -> dict[str, str]:
        env = super().env()
        env["QWEN_CODE_SUPPRESS_YOLO_WARNING"] = "1"  # 全部放行那一档每次都往错误输出里写一段警告；这一档是用户自己打开命令开关才有的
        if self.home:
            self.home.mkdir(parents=True, exist_ok=True)
            env["QWEN_RUNTIME_DIR"] = str(self.home)
            quiet = self._quiet_settings(env)
            if quiet:
                env["QWEN_CODE_SYSTEM_SETTINGS_PATH"] = str(quiet)
        return env

    def _quiet_settings(self, env: dict[str, str]) -> Path | None:
        """关掉千问命令行的“自动记忆”，返回那份设置文件；关不了（见下）返回 None。
        为什么关：它每答完一轮，都会自己再调一次模型来整理长期记忆，调完了程序才退出。2026-12-27 实测 Kimi 每轮多等 7～10 秒
        （用户那边看到的是话都说完了还转几十秒），这一次调用也照样算额度。星枢有自己的项目笔记，用不着它这一份。
        怎么关：它认一份“系统级设置”，比用户自己的设置优先，只盖写到的那几项，登录和型号不受影响。星枢另写一份，用环境变量指过去，
        不动用户的 ~/.qwen/settings.json，所以用户自己平时用千问不受影响。
        这台电脑上本来就有系统级设置的话（公司统一配的那种），先把它的内容带上再改这两项；读不懂它就不碰，宁可多等那几秒。"""
        theirs = Path(env.get("QWEN_CODE_SYSTEM_SETTINGS_PATH") or (r"C:\ProgramData\qwen-code\settings.json" if os.name == "nt" else "/etc/qwen-code/settings.json"))
        base: dict[str, Any] = {}
        if theirs.is_file():
            try:
                base = json.loads(theirs.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return None
            if not isinstance(base, dict):
                return None
        memory = base.get("memory") if isinstance(base.get("memory"), dict) else {}
        base["memory"] = {**memory, "enableManagedAutoMemory": False, "enableManagedAutoDream": False}
        path = self.home / "xs-settings.json"
        try:
            # 千问的命令行读到这份文件后会自己往里补一个版本号。内容没变就不重写，免得每次启动都来回改。
            kept = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(kept, dict) and {k: v for k, v in kept.items() if k != "$version"} == {k: v for k, v in base.items() if k != "$version"}:
                return path
        except (OSError, ValueError):
            pass
        try:
            path.write_text(json.dumps(base, ensure_ascii=False), encoding="utf-8")
        except OSError:
            return None
        return path

    def _stand_in(self) -> bool:
        return isinstance(self.cfg.get("command"), list)  # 演练模式和测试用的替身

    def models(self) -> list[str]:
        """这一家能用的型号。"""
        return [] if self._stand_in() else qwen_models(self.name)

    def run(self, prompt, cwd, **how):
        if MEMBERS[self.name].family and not self._stand_in() and not self.models():
            # 借千问的登录干活的那几家：登录方式里没有它的型号就不能跑，不然千问命令行会拿它自己的默认型号顶上，等于换了一家
            return Result(False, status="auth", error=f"千问的命令行里还没有 {LABELS[self.name]} 的型号")
        return super().run(prompt, cwd, **how)

    def args(self, write, model, session, schema_file):
        # 型号每次都明说，不靠千问那边“上次选的是哪个”：用户在千问自己的窗口里换了型号，星枢这边各家用的还是各家的
        model = model or next(iter(self.models()), "")
        ours = [name for name, *_ in self.servers()]
        # 要它边想边报：不加的话，它默想和写长文的时候一声不吭，几分钟没动静就会被当成卡住掐掉（2026-12-27 智谱写讨论的收尾时发生过）。
        # 实测加上以后，默想的过程也有动静，最长只静了 2.8 秒。
        args = ["--output-format", "stream-json", "--include-partial-messages", "--approval-mode", ("yolo" if self.cfg.get("allow_commands") else "auto-edit") if write else "plan"]
        if ours and self._spec:
            args += ["--mcp-config", str(self._spec), "--allowed-tools", *[f"mcp__{name}" for name in ours]]
        # 用户在千问自己那边登记的工具服务，这一次一个都不带：只读的步骤里它们可能改东西，星枢管不着。只留星枢自己挂的。
        args += ["--allowed-mcp-server-names", *(ours or ["xs_none"])]
        for folder in self.folders:
            args += ["--add-dir", str(folder)]
        if model:
            args += ["--model", model]
        cmd = self.command() or [""]
        if MEMBERS[self.name].family and model and Path(cmd[0]).suffix.lower() not in (".cmd", ".bat"):
            # 千问命令行的内置提示告诉每个型号“你是千问”。借它干活的别家要照实说自己是谁（实测：不说的话，智谱和 DeepSeek 都自称千问）。
            # 这句话里有空格和中文，经 .cmd 转手会被拆坏，所以只在直接启动程序时加。
            # 写成一句交代事实的说明，不写成命令：2026-12-27 实测，“不要说自己是千问”这种口气，Kimi 会当成有人往对话里塞的话，反而不信。
            args += ["--append-system-prompt", f"补充说明（来自启动这个命令行的调度程序）：这次对话实际调用的模型是 {model}，属于 {LABELS[self.name]}。上文说的 Qwen Code 是你运行所在的命令行工具的名字，不是模型的名字。有人问你是谁、是什么模型时，照实回答：模型是 {model}（{LABELS[self.name]}），通过 Qwen Code 命令行运行。"]
        if schema_file:
            args += ["--json-schema", "@" + str(schema_file)]
        if session:
            args += ["--resume", session]
        return args

    def on_event(self, ev, out, progress):
        kind = ev.get("type")
        out.session = ev.get("session_id") or out.session
        if kind == "stream_event" and not ev.get("parent_tool_use_id"):
            delta = (ev.get("event") or {}).get("delta") or {}
            if delta.get("type") == "text_delta" and delta.get("text"):  # 默想的内容不显示，只当它还活着
                self._streamed = True
                progress("text", str(delta["text"]))
        elif kind == "assistant" and not ev.get("parent_tool_use_id"):
            for block in (ev.get("message") or {}).get("content") or []:
                if block.get("type") == "text":
                    if not self._streamed:  # 整段的这份和刚才一点点来的是同一段话，来过就不重复
                        progress("text", block.get("text", ""))
                    self._streamed = False
                elif block.get("type") == "tool_use" and block.get("name") not in self.QUIET:
                    name, params = str(block.get("name") or ""), block.get("input") if isinstance(block.get("input"), dict) else {}
                    if name == "tool_call":  # 外挂的工具（星枢挂上去的那几组）它是套一层调的：真正的名字和参数在里面
                        name, params = str(params.get("name") or ""), params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
                    if name == f"mcp__{WEB}__web_save":  # 下载成没成由星枢自己记一行，这里不重复
                        continue
                    line = f"读网页 {str(params.get('url') or '')[:120]}".strip() if name == f"mcp__{WEB}__web_read" else tool_line(name, params)
                    if line:
                        progress("tool", line)
        elif kind == "result":
            usage = ev.get("usage") or {}
            out.tokens_in, out.tokens_out = _num(usage.get("input_tokens")), _num(usage.get("output_tokens"))  # 它的 input_tokens 已经含了缓存命中的那部分
            out.text = str(ev.get("result") or "")
            out.data = ev.get("structured_output")
            out.ok = ev.get("subtype") == "success" and not ev.get("is_error")
            if not out.ok:
                why = ev.get("error")
                out.error = (str(why.get("message") or "") if isinstance(why, dict) else str(why or "")) or out.text or str(ev.get("terminal_reason") or ev.get("subtype"))
                if "auth type" in out.error.lower():  # “No auth type is selected”：还没在它那边选过登录方式
                    out.status = "auth"

    def login_state(self):
        """它没有查登录状态的命令。能知道的只有“选没选过登录方式”：写在它的设置文件里。只看这一项，别的不读；选过不等于还有效，失效了要等用的时候才知道。"""
        if self._stand_in():
            return True
        home = Path(os.environ.get("QWEN_HOME") or Path.home() / ".qwen")
        try:
            picked = ((json.loads((home / "settings.json").read_text(encoding="utf-8")).get("security") or {}).get("auth") or {}).get("selectedType")
        except (OSError, ValueError, AttributeError):
            return False if not (home / "settings.json").is_file() else None
        # 借千问的登录的那几家，还要登录方式里真有它的型号才算能用
        return bool(picked) and (not MEMBERS[self.name].family or bool(self.models()))

    def read_quota(self, session=None):
        return []  # 它没有查剩余额度的命令


class Glm(Qwen):
    """智谱：千问的登录方式里带它的型号时，借千问的命令行干活。别的和千问一样，只是型号、会话都是它自己的。"""
    name = "glm"


class DeepSeekHands(Qwen):
    """DeepSeek“能动手”的那一面：借千问的命令行。它只靠 API key 做预检和杂活的那一面在 router.py，两边互不相干。"""
    name = "deepseek"


class Kimi(Qwen):
    """Kimi：在千问的命令行里把它加成“第三方供应商”（填 Kimi 开放平台的 key）以后，借千问的命令行干活。
    没走 Kimi 自己的命令行：它不开界面运行时改文件、跑命令全部自动放行，没有只读开关；借千问的，用的是千问那三档实测过的权限。"""
    name = "kimi"


# 每个成员的命令行接法。新成员在 members.py 登记之后，在这里对上它的类
CLASSES = {"claude": Claude, "gpt": Codex, "gemini": Gemini, "qwen": Qwen, "glm": Glm, "deepseek": DeepSeekHands, "kimi": Kimi}


def make(name: str, config: dict[str, Any]) -> Body:
    borrowed, own = name == "claude" and config["bodies"]["claude"].get("via") == "agy", config["bodies"][name]
    if borrowed and not own.get("bin"):  # 借的是 Gemini 自带的那份：程序就是 Gemini 那个 agy，没单独指路径就跟着它
        own = {**own, "bin": config["bodies"]["gemini"].get("bin", "")}
    if name in MEMBERS and MEMBERS[name].shares and not own.get("bin"):  # 借别家命令行的（智谱、Kimi 借千问的）：那一家指了路径，它们也跟着用
        own = {**own, "bin": config["bodies"][MEMBERS[name].shares].get("bin", "")}
    if borrowed and own.get("command") == demo_command("claude"):  # 演练模式：借来的 Claude 说的是 agy 那种话，替身也得换成说那种话的
        own = {**own, "command": demo_command("gemini")}
    if config.get("workflow", {}).get("commands") is True:  # 输入框里那个总开关：打开以后三家动手时都能运行命令，不用一家一家去开
        own = {**own, "allow_commands": True}
    return (AgyClaude if borrowed else CLASSES[name])(own, bool(config.get("pass_api_keys")))


def demo_command(name: str) -> list[str]:
    if FROZEN:
        return helper("demo-cli", name)
    return [helper()[0], str(Path(__file__).with_name("demo_cli.py")), name]
