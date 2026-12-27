"""配置：默认值写在代码里，用户改动存 data/config.json。"""

from __future__ import annotations

import copy
import json
import os
import sys
import threading
from pathlib import Path
from typing import Any

from . import members
from .members import BODIES  # 成员的名单在 members.py 里登记；这里拿到的是同一个列表

ROOT = Path(__file__).resolve().parent.parent
FROZEN = bool(getattr(sys, "frozen", False))  # 打包成 exe 后为真


def _home() -> Path:
    """数据放哪：源码运行放项目里；装好的程序放用户目录，升级和卸载都不会动它。"""
    if os.environ.get("TRIBODY_HOME"):
        return Path(os.environ["TRIBODY_HOME"]).resolve()
    if not FROZEN:
        return ROOT
    return Path(os.environ["LOCALAPPDATA"]) / "StarNexus"


HOME = _home()


def helper(*args: str) -> list[str]:
    """另起一个自己的进程做小事；源码运行时要在 ROOT 下启动。"""
    if FROZEN:
        return [sys.executable, *args]
    exe = sys.executable
    if exe.lower().endswith("pythonw.exe"):
        exe = exe[:-5] + ".exe"
    return [exe, "-X", "utf8", "-m", "tribody", *args]

DEFAULTS: dict[str, Any] = {
    "bodies": {
        # reserve_pct：已知剩余额度低于这个百分比就不再派活。
        # 三家统一用中等思考强度；agy 的强度写在模型名里，所以 effort 留空。
        # cap_5h：5 小时内最多调用几次，0 表示不限。
        "claude": {
            # via：cli 用自己的 Claude 订阅，agy 用反重力自带的 Claude 额度。
            "via": "cli",
            "enabled": True, "bin": "", "model": "claude-opus-5-6", "light_model": "", "saver_model": "claude-sonnet-5-6",
            "effort": "medium", "reserve_pct": 5, "cap_5h": 0, "idle_timeout_s": 900,
            # context_tokens：这家的模型一次能装多少 token，0 表示不知道。对话压缩的阈值不会超过已知值的六成。
            # Claude 的 100 万来自官方文档（2026-12）；GPT 和 Gemini 在本机查不到，留给用户填。
            "context_tokens": 1_000_000,
            # 关：主笔只能读写文件，命令由星枢代跑。开：用 Claude Code 的 auto 权限模式。
            "allow_commands": False,
            # 这一家擅长什么、不适合什么。主持人决定把事情交给谁时看的就是这两句；用户可以按自己的体验改。
            "good": "写代码和长篇写作",
            "bad": "日常的问答和杂事。它的额度要留给协作开发，除非用户点了它的名，否则不要交给它",
        },
        "gpt": {
            "enabled": True, "bin": "", "model": "gpt-6.3-astra", "light_model": "", "saver_model": "gpt-6-luna",
            "effort": "medium", "reserve_pct": 10, "cap_5h": 0, "idle_timeout_s": 900, "context_tokens": 0,
            # 它写代码时本来就在沙箱里跑命令。关：要联网的命令先被沙箱拦下，再由 Codex 自己的审核决定放不放。开：沙箱直接放开联网。
            "allow_commands": False,
            "good": "数学、逻辑推理、查漏洞、挑错",
            "bad": "",
        },
        "gemini": {
            "enabled": True, "bin": "", "model": "gemini-4-neon-medium", "light_model": "", "saver_model": "",
            "effort": "", "reserve_pct": 10, "cap_5h": 0, "idle_timeout_s": 240, "context_tokens": 0,
            # 关：命令一律不放行，只能读写文件。开：写代码的那一步可以自己跑命令。
            "allow_commands": False,
            "good": "看图片，通读长文档、多份文件或整个项目",
            "bad": "",
        },
    },
    # 每个角色按顺序找人，前一个不可用就换下一个。
    # 按特长排的：Gemini 主持（理解用户、决定做法、综合）、通读项目、看图、核对需求；Claude 的额度留给写代码；GPT 查逻辑、也能接手写。
    "roles": {
        # 主持人：用户的每句话先到它这里，由它决定自己答还是交给哪种做法。它只能读，改文件只能交给协作开发。
        "host": ["gemini", "gpt", "claude"],
        "scout": ["gemini"],
        "plan": ["claude", "gpt", "gemini"],
        "build": ["claude", "gpt", "gemini"],
        "review": ["gpt", "gemini", "claude"],
        "synth": ["claude", "gpt", "gemini"],
        "answer": ["claude", "gpt", "gemini"],
        "route": ["claude", "gpt", "gemini"],
        "browse": ["gemini", "gpt", "claude"],
    },
    "workflow": {
        # 同时请这几位审查，各有各的检查重点（见 prompts.FOCUS）。缺席的由名单外的人按同样的重点补上。
        "review_panel": ["gpt", "gemini"],
        # 各自独立出一版方案，再由主笔合并。
        "planners": ["claude", "gpt"],
        "dual_plan": True,
        # 审查不过时返工几次；最后一次返工之后做最后审查，仍有意见就交给用户定。
        "max_rounds": 1,
        # 总的命令开关（输入框里文件夹右边那个）。开：三家在动手的步骤里都可以自己运行命令，不再一条一条问；
        # 带脚本的技能包靠它才跑得起来。关：各家按自己那一页的开关来。只是回答问题的步骤始终不能运行命令。
        "commands": False,
        # 记项目笔记、压缩长对话这类纯文字的杂活，有 DeepSeek 的 key 时交给它做，省下三家的额度；它做不了时照旧由三家来。
        # 开着的话，对话的原文会发给 DeepSeek（一眼能认出的密钥会先抹掉）。
        "deepseek_chores": True,
        # 返工的轮数用完、审查还是没过时：交给用户之前，先换写代码顺位里的下一家接手再改一次。一轮任务里只换这一次。
        "takeover": True,
        "approve_plan": True,
        "use_scout": True,
        # 改动涉及网页时，自动截图给审查者看。
        "screenshots": True,
        # 改动涉及网页时，让看图的那位审查者（还有写代码的人）自己在内置浏览器里打开预览页点一点。只碰本机的预览页；桌面窗口没开着就退回只看截图。
        "live_check": True,
        # 一句话进来以后怎么决定做法。host：交给主持人，它带着完整对话自己决定，每一步都摆在对话里；
        # route：老办法，先让一个模型只看这一句话，在几种做法里选一种。
        "flow": "host",
        # deepseek（要先填 key）或 claude。主持人方式下，选了 deepseek 它只做预检：这句话简单还是复杂，决定主持人用轻量型号还是强型号。
        # 老办法下，它决定“做什么”。
        "router": "claude",
        # 自动判断时，简单的任务用省的型号（各家的 saver_model）。用户点名了模型就不换。
        "auto_light": True,
        # 填 claude 时，它不写代码，只在方案有分歧、最后审查仍有争议时出主意。留空表示不用顾问。
        "advisor": "",
        # Claude 用哪份额度：auto 自动（订阅的能用就用订阅的；没装或没登录，而 Gemini 能用，就借 Gemini 自带的那份），cli 只用订阅的，agy 只用 Gemini 自带的。
        # 用 Gemini 自带的那份时走“顾问策略”（见下面的 ADVISOR）：那份额度少，Claude 只当顾问。
        "claude_from": "auto",
        # 对话累计超过这么多 token（估算）就自动压缩：最早的几轮写成摘要，最初的要求和最近几轮保留原文。
        "compact_tokens": 500_000,
        # 给每个项目文件夹记一份长期笔记，跨对话带上。
        "memory": True,
        "step_timeout_s": 2700,
        "check_timeout_s": 900,
    },
    # 省额规则：剩余低于 low_pct 就少走步骤、小活换省的型号；低于 ask_pct，开发和会审先停下来问用户；
    # 一个任务用掉某家 task_pct 个百分点也会停下来问。再低于各家的 reserve_pct 就不派活了。
    "saver": {"on": True, "low_pct": 30, "ask_pct": 15, "task_pct": 40},
    # 让模型操作右侧栏里的网页（读、点、输入）。control 默认关；sites 是用户点过“一直允许”的网站。
    "browser": {"control": False, "sites": []},
    # 桌宠：一个浮在桌面上的小人，跟着星枢的状态演动画。默认不出来；size 是人物的高度（像素）。只在桌面程序里有。
    "pet": {"on": False, "size": 220},
    # 程序本身的设置。close：点窗口的关闭时，tray 是收到右下角的托盘里接着跑，quit 是整个退出（没做完的任务后台会做完再退）。
    # works：让星枢自己新建项目时放在哪个文件夹；留空用默认的（安装版是“文档\星枢作品”）。
    "app": {"close": "quit", "works": ""},
    # 用户登记的插件（MCP 服务）：名字 → 启动命令和几个开关。密钥不在这里，另外加密存放。见 plugins.py。
    "plugins": {},
    # 用户自己存的分工方案：名字 → 每个角色谁来、按什么顺序（见下面的 lineup_of）。自带的两个模板不存在这里，见 templates()。
    "lineups": {},
    # 默认不把 API key 传给 CLI，避免绕过订阅、悄悄按量计费。
    "pass_api_keys": False,
    # 安装版每 6 小时看一次有没有新版本。
    "update_check": True,
    "projects": {},
}

# 每一家在设置里都要有的那几项。后来登记的成员没写全的，用这里的补上。
BODY_BASE: dict[str, Any] = {"enabled": True, "bin": "", "model": "", "light_model": "", "saver_model": "", "effort": "", "reserve_pct": 10, "cap_5h": 0,
                             "idle_timeout_s": 900, "context_tokens": 0, "allow_commands": False, "good": "", "bad": ""}
_ORIGINAL = set(DEFAULTS["bodies"])  # 最早的三家：默认值直接写在上面


def _roster() -> None:
    """成员名单变了：后来登记的成员在默认设置里补上它那一份，注销了的拿掉。分工的默认顺位不动，新成员要用户自己拖进星座。"""
    for name in [n for n in DEFAULTS["bodies"] if n not in _ORIGINAL and n not in members.MEMBERS]:
        del DEFAULTS["bodies"][name]
    for name, member in members.MEMBERS.items():
        if name not in DEFAULTS["bodies"]:
            DEFAULTS["bodies"][name] = {**BODY_BASE, **copy.deepcopy(member.defaults)}


members.watch(_roster)

# 顾问策略：订阅的 Claude 用不了、改借 Gemini（反重力）自带的那份 Claude 额度时用。策略参考 TriBody-Agents：Gemini 做中枢，GPT 执行，Claude 只在关键处请教。
# 以前这是单独的一个“顾问版”，现在并进来了，由 workflow.claude_from 和检测结果决定用不用（见 server.App.strategy）。
ADVISOR: dict[str, Any] = {
    "bodies": {"claude": {"via": "agy", "model": "claude-opus-5-5-medium", "saver_model": "", "effort": "", "reserve_pct": 10, "cap_5h": 3, "idle_timeout_s": 240, "context_tokens": 0}},
    # 这时的 Claude 用的是反重力里附带的那点额度，比订阅少得多：不主持、不写代码、不占会审的席位，只当顾问。
    "roles": {"host": ["gemini", "gpt"], "scout": ["gemini"], "plan": ["gemini", "gpt"], "build": ["gpt", "gemini"], "review": ["gemini", "gpt"], "synth": ["gemini", "gpt"],
              "answer": ["gemini", "gpt"], "route": ["gemini", "gpt"], "browse": ["gemini", "gpt"]},
    "workflow": {"planners": ["gemini", "gpt"], "review_panel": ["gemini"], "advisor": "claude"},
}
# 两种策略各存各的那几项：在常规策略下调的分工顺序，不影响顾问策略的；反过来也一样。别的设置两边共用。
SPLIT = (("roles",), ("bodies", "claude"), ("workflow", "planners"), ("workflow", "review_panel"), ("workflow", "advisor"))


# —— 分工方案 —— 一套方案只管“每个角色谁来、按什么顺序”和跟着角色走的两个开关；模型、额度、超时这些不在里面。
TEMPLATES = ("标准", "顾问")
MAX_LINEUPS = 12


def lineup_of(cfg: dict[str, Any]) -> dict[str, Any]:
    """从一份完整的设置里取出分工方案那一部分。"""
    flow = cfg["workflow"]
    return copy.deepcopy({"roles": cfg["roles"], "planners": flow["planners"], "review_panel": flow["review_panel"], "advisor": flow["advisor"],
                          "use_scout": flow["use_scout"], "dual_plan": flow["dual_plan"]})


def templates() -> dict[str, dict[str, Any]]:
    """自带的两个模板：平常那套，和 Claude 借 Gemini 自带额度时的那套。它们跟着程序的默认值走，不能改。"""
    return {"标准": lineup_of(DEFAULTS), "顾问": lineup_of(_merge(DEFAULTS, ADVISOR))}


def clean_lineups(value: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(value, dict):
        raise ValueError("分工方案的格式不对")
    if len(value) > MAX_LINEUPS:
        raise ValueError(f"分工方案最多存 {MAX_LINEUPS} 套")
    out = {}
    for name, item in value.items():
        if not isinstance(name, str) or not name.strip() or len(name) > 20 or name != name.strip():
            raise ValueError("方案的名字要 1 到 20 个字，前后不能有空格")
        if name in TEMPLATES:
            raise ValueError(f"“{name}”是自带模板的名字，换一个")
        if not isinstance(item, dict) or not isinstance(item.get("roles"), dict):
            raise ValueError(f"方案“{name}”的格式不对")
        chains = {role: item["roles"].get(role) for role in DEFAULTS["roles"]} | {k: item.get(k) for k in ("planners", "review_panel")}
        for role, chain in chains.items():
            if not isinstance(chain, list) or any(b not in BODIES for b in chain) or len(set(chain)) != len(chain):
                raise ValueError(f"方案“{name}”里的 {role} 只能填 {', '.join(BODIES)}，而且不能重复")
        if not chains["host"] or not chains["build"] or not chains["review_panel"]:
            raise ValueError(f"方案“{name}”里主持、动手、审查都至少要有一家")
        if item.get("advisor") not in ("", *BODIES) or not isinstance(item.get("use_scout"), bool) or not isinstance(item.get("dual_plan"), bool):
            raise ValueError(f"方案“{name}”的格式不对")
        out[name] = {"roles": {role: list(chains[role]) for role in DEFAULTS["roles"]}, "planners": list(chains["planners"]), "review_panel": list(chains["review_panel"]),
                     "advisor": item["advisor"], "use_scout": item["use_scout"], "dual_plan": item["dual_plan"]}
    return out


def _at(data: dict, path: tuple[str, ...]) -> Any:
    for key in path:
        if not isinstance(data, dict) or key not in data:
            return None
        data = data[key]
    return data


def _put(data: dict, path: tuple[str, ...], value: Any) -> None:
    """把 path 这一项整份换成 value；value 是 None 就删掉（连带空了的上一层）。"""
    if value is None:
        if len(path) == 1:
            data.pop(path[0], None)
        elif isinstance(data.get(path[0]), dict):
            _put(data[path[0]], path[1:], None)
            if not data[path[0]]:
                del data[path[0]]
        return
    for key in path[:-1]:
        data = data.setdefault(key, {})
    data[path[-1]] = copy.deepcopy(value)


def data_dir() -> Path:
    override = os.environ.get("TRIBODY_DATA")
    path = Path(override).resolve() if override else HOME / "data"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _merge(base: dict, extra: dict) -> dict:
    out = copy.deepcopy(base)
    for key, value in extra.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _merge(out[key], value)
        else:
            out[key] = value
    return out


def _changes(base: dict, new: dict) -> dict:
    """只留下和默认值不同的部分，这样以后默认分工调整时，没改过的设置会跟着更新。"""
    out = {}
    for key, value in new.items():
        if isinstance(value, dict) and isinstance(base.get(key), dict):
            inner = _changes(base[key], value)
            if inner:
                out[key] = inner
        elif key not in base or base[key] != value:
            out[key] = value
    return out


def _int(value: Any, low: int, high: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} 必须是数字")
    if not low <= int(value) <= high:
        raise ValueError(f"{name} 必须在 {low} 到 {high} 之间")
    return int(value)


def validate(cfg: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(cfg["update_check"], bool):
        raise ValueError("自动检查更新必须是开或关")
    for name in BODIES:
        body = cfg["bodies"][name]
        for key in ("enabled", "allow_commands"):
            if key in body and not isinstance(body[key], bool):
                raise ValueError(f"{name}.{key} 必须是开或关")
        for key in ("bin", "model", "light_model", "saver_model", "effort"):
            if not isinstance(body[key], str):
                raise ValueError(f"{name}.{key} 必须是文字")
        for key, what in (("good", "擅长"), ("bad", "不适合")):  # 这两句会原样写给主持人看，所以只收一行、不太长的文字
            if not isinstance(body[key], str):
                raise ValueError(f"{name} 的“{what}”必须是文字")
            body[key] = " ".join(body[key].split())
            if len(body[key]) > 120:
                raise ValueError(f"{name} 的“{what}”太长了，最多 120 个字")
        for key in ("model", "light_model", "saver_model", "effort"):
            # 这些值会成为命令行参数，不允许伪装成开关或夹带特殊字符。
            if body[key] and not all(c.isalnum() or c in "-._[]:/" for c in body[key]):
                raise ValueError(f"{name}.{key} 含有不支持的字符")
            if body[key].startswith("-"):
                raise ValueError(f"{name}.{key} 不能以 - 开头")
        body["reserve_pct"] = _int(body["reserve_pct"], 0, 100, "保留额度")
        body["cap_5h"] = _int(body["cap_5h"], 0, 10000, "5 小时调用上限")
        body["idle_timeout_s"] = _int(body["idle_timeout_s"], 5, 7200, "无响应超时")
        body["context_tokens"] = _int(body["context_tokens"], 0, 50_000_000, "上下文大小")
    for role, chain in list(cfg["roles"].items()) + [(k, cfg["workflow"][k]) for k in ("review_panel", "planners")]:
        if not isinstance(chain, list) or any(b not in BODIES for b in chain):
            raise ValueError(f"{role} 只能填 {', '.join(BODIES)}")
    saver = cfg["saver"]
    if not isinstance(saver["on"], bool):
        raise ValueError("省额规则必须是开或关")
    for key, label in (("low_pct", "开始省着用"), ("ask_pct", "先问我"), ("task_pct", "单个任务上限")):
        saver[key] = _int(saver[key], 0, 100, label)
    if saver["ask_pct"] > saver["low_pct"]:
        raise ValueError("“先问我”的百分比不能高于“开始省着用”的")
    if not isinstance(cfg["pet"]["on"], bool):
        raise ValueError("桌宠必须是开或关")
    cfg["pet"]["size"] = _int(cfg["pet"]["size"], 120, 480, "桌宠的大小")
    if cfg["app"]["close"] not in ("quit", "tray"):
        raise ValueError("关闭窗口时只能选收到托盘或直接退出")
    works = cfg["app"]["works"]
    if not isinstance(works, str) or (works and not (Path(works).is_absolute() and Path(works).is_dir())):
        raise ValueError("新项目的保存位置要是一个已经存在的文件夹")
    if not isinstance(cfg["browser"]["control"], bool):
        raise ValueError("操作浏览器必须是开或关")
    from .browser import clean_sites  # 放在这里导入，免得两个模块互相等
    cfg["browser"]["sites"] = clean_sites(cfg["browser"]["sites"])
    from .plugins import clean as clean_plugins
    cfg["plugins"] = clean_plugins(cfg["plugins"])
    cfg["lineups"] = clean_lineups(cfg["lineups"])
    flow = cfg["workflow"]
    if cfg["bodies"]["claude"]["via"] not in ("cli", "agy"):
        raise ValueError("Claude 的来源只能是 cli 或 agy")
    if flow["advisor"] not in ("", *BODIES):
        raise ValueError(f"顾问只能填 {', '.join(BODIES)} 之一，或者留空")
    if flow["claude_from"] not in ("auto", "cli", "agy"):
        raise ValueError("Claude 用哪份额度只能选 auto、cli 或 agy")
    if flow["flow"] not in ("host", "route"):
        raise ValueError("决定做法的方式只能选 host 或 route")
    if not cfg["roles"]["host"]:
        raise ValueError("主持人至少要有一家")
    if flow["router"] not in ("claude", "deepseek"):
        raise ValueError("意图判断只能选 claude 或 deepseek")
    if not isinstance(flow["live_check"], bool):
        raise ValueError("实际打开页面检查必须是开或关")
    if not isinstance(flow["memory"], bool):
        raise ValueError("项目笔记必须是开或关")
    flow["compact_tokens"] = _int(flow["compact_tokens"], 1000, 50_000_000, "自动压缩的阈值")
    flow["max_rounds"] = _int(flow["max_rounds"], 0, 5, "返工轮数")
    if not isinstance(flow["takeover"], bool):
        raise ValueError("返工后换一家接手必须是开或关")
    if not isinstance(flow["commands"], bool):
        raise ValueError("允许运行命令必须是开或关")
    if not isinstance(flow["deepseek_chores"], bool):
        raise ValueError("把杂活交给 DeepSeek 必须是开或关")
    flow["step_timeout_s"] = _int(flow["step_timeout_s"], 10, 86400, "单步超时")
    flow["check_timeout_s"] = _int(flow["check_timeout_s"], 5, 86400, "检查超时")
    return cfg


def _staffed(cfg: dict[str, Any]) -> dict[str, Any]:
    """用户改设置时才查：必选的角色不能空着。读旧设置时不查，免得以前存下的东西让程序起不来。"""
    for chain, label in ((cfg["roles"]["build"], "动手"), (cfg["workflow"]["review_panel"], "审查")):
        if not chain:
            raise ValueError(f"“{label}”至少要有一家")
    return cfg


class Config:
    """设置。文件里只存和默认值不同的部分。

    有两种策略：常规的，和顾问的（advising）。SPLIT 里那几项两种策略各有各的默认值、各存各的：
    常规策略下改的直接存在文件里；顾问策略下改的存在文件的 "advising" 这一项底下。别的设置两边共用。"""

    def __init__(self, path: Path | None = None, overrides: dict | None = None, advising: bool = False):
        self.path = path or data_dir() / "config.json"
        self._lock = threading.Lock()
        self._saved: dict[str, Any] = {}
        if self.path.exists():
            self._saved = json.loads(self.path.read_text(encoding="utf-8"))
        self._overrides, self.advising = overrides or {}, advising
        self._data = self._build(advising)

    def _defaults(self, advising: bool) -> dict[str, Any]:
        return _merge(DEFAULTS, ADVISOR) if advising else DEFAULTS

    def _build(self, advising: bool) -> dict[str, Any]:
        """某种策略下实际生效的设置。"""
        data = _merge(DEFAULTS, {k: v for k, v in self._saved.items() if k != "advising"})
        if advising:
            for path in SPLIT:  # 这几项不看常规策略下改过什么：先回到顾问策略的默认值，再叠上顾问策略下改过的
                _put(data, path, _at(self._defaults(True), path))
            data = _merge(data, self._saved.get("advising") or {})
        return validate(_merge(data, self._overrides))

    def get(self) -> dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self._data)

    def peek(self, advising: bool) -> dict[str, Any]:
        """另一种策略下的设置长什么样（不切换过去）。检测订阅版 Claude 在不在时要用常规策略里它的程序路径。"""
        with self._lock:
            return self._build(advising)

    def advise(self, advising: bool) -> bool:
        """切换策略。返回是不是真的变了。"""
        with self._lock:
            if advising == self.advising:
                return False
            self.advising, self._data = advising, self._build(advising)
            return True

    def update(self, patch: dict[str, Any]) -> dict[str, Any]:
        unknown = set(patch) - set(DEFAULTS)
        if unknown:
            raise ValueError(f"未知配置项：{', '.join(sorted(unknown))}")
        with self._lock:
            return self._write(_staffed(validate(_merge(self._data, patch))))

    def replace(self, key: str, value: Any) -> dict[str, Any]:
        """把某一项整份换掉。合并只会添和改，删东西要用这个。"""
        if key not in DEFAULTS:
            raise ValueError(f"未知配置项：{key}")
        with self._lock:
            return self._write(validate({**copy.deepcopy(self._data), key: value}))

    def save_lineup(self, name: str, lineup: dict[str, Any] | None) -> dict[str, Any]:
        """存一套分工方案（同名的覆盖）；lineup 是 None 就删掉。"""
        with self._lock:
            saved = copy.deepcopy(self._data["lineups"])
            if lineup is None:
                if name not in saved:
                    raise KeyError(name)
                del saved[name]
            else:
                saved[name] = lineup
            return self._write(validate({**copy.deepcopy(self._data), "lineups": saved}))

    def _write(self, new: dict[str, Any]) -> dict[str, Any]:
        saved = _changes(DEFAULTS, new)
        if self.advising:  # 那几项各存各的：这次改的记到顾问策略名下，常规策略名下的原样留着
            mine: dict[str, Any] = {}
            for path in SPLIT:
                diff = _changes({"x": _at(self._defaults(True), path)}, {"x": _at(new, path)}).get("x")
                _put(mine, path, diff)
                _put(saved, path, _at(self._saved, path))
            if mine:
                saved["advising"] = mine
        elif self._saved.get("advising"):
            saved["advising"] = self._saved["advising"]
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(saved, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)
        self._saved, self._data = saved, new
        return copy.deepcopy(new)
