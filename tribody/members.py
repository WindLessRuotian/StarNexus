"""成员登记表：星枢能调度的每一家模型一条记录。

别处要知道“有哪几家、叫什么、怎么装、能干什么”，都从这里取，不各写各的。
加一家要做两件事：在这里登记一条；在 bodies.py 里写它的命令行接法（一个 Body 的子类，登记到 CLASSES 里）。
这个文件不依赖别的模块，谁都可以放心引用。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable


@dataclass(frozen=True)
class Member:
    id: str                             # 内部用的名字：小写字母，也是设置、头像、颜色用的那个键
    label: str                          # 给人看的名字，也是 @ 点名时写的
    names: tuple[str, ...] = ()         # 点名时也认的别的写法（比如中文名）
    hands: bool = True                  # 能不能动手：读写项目里的文件、跑命令。只收发文字的成员是 False，进不了“动手”和“侦察”
    eyes: bool = False                  # 看图是不是它的强项：审查要看截图时，优先让这样的成员来看
    forte: str = ""                     # 主持人眼里它擅长什么（用户没在配置里填“擅长/不适合”时用这一句）
    cli: str = ""                       # 它的命令行叫什么，给人看的（退出登录的确认框里会写）
    source: str = ""                    # 官方安装脚本的地址；安装只运行这个地址上的脚本
    login: tuple[str, ...] = ()         # 拉起登录的参数
    logout: tuple[str, ...] = ()        # 退出登录的参数
    polled: bool = False                # 登录时能不能安静地边等边查状态；不能的要等登录窗口自己关掉再查
    account: str = ""                   # 配置向导里那句“用你的××账号登录。”
    manual: tuple[str, str] = ("", "")  # 命令行自检（python -m tribody doctor）教人手动安装、手动登录的两句
    color: tuple[str, str] = ("", "")   # 界面上代表它的颜色（浅色主题、深色主题）。留空表示样式表里已经写了
    optional: bool = False              # 可选的成员：默认不启用，没装也不算“缺一家”；装好登录好，或者用户自己点了启用，才参加干活
    effort: bool = True                 # 思考强度能不能由星枢在启动时指定。不能的（要在它自己的设置里调），配置里就不显示那一排档位
    shares: str = ""                    # 借用哪个成员的命令行和登录（比如套餐里的 DeepSeek、智谱借千问的）。借用的没有自己的安装和登录，额度也是同一份
    family: tuple[str, ...] = ()        # 型号编号以这些开头的归它。几家共用一个命令行时靠这个分清谁用谁的型号；留空的那一家拿走没人认领的
    meter: bool = True                  # 它的命令行查不查得到剩余额度。查不到的（千问的命令行没有这个功能），界面上改成显示星枢记下的已用量
    wallet: str = ""                    # 额度算在哪一份上。留空：和借用的那一家同一份。填了：它另有自己的 key，额度单独算（实际以命令行设置里各型号用的 key 为准）
    defaults: dict[str, Any] = field(default_factory=dict)  # 它在设置里的默认值。最早的三家写在 config.py 里，这里留空


MEMBERS: dict[str, Member] = {}
BODIES: list[str] = []          # 成员的 id，按登记的先后。别的模块拿到的是同一个列表，后来登记的也看得见
LABELS: dict[str, str] = {}     # id → 给人看的名字
_watchers: list[Callable[[], None]] = []


def register(member: Member) -> None:
    if not member.id.isascii() or not member.id.isalnum() or member.id != member.id.lower():
        raise ValueError("成员的 id 只能是小写字母和数字")
    taken = {name: m.id for m in MEMBERS.values() if m.id != member.id for name in (m.label.lower(), *(n.lower() for n in m.names))}
    clash = [n for n in (member.label, *member.names) if n.lower() in taken]
    if clash:
        raise ValueError(f"“{clash[0]}”这个名字已经是别的成员的了")
    MEMBERS[member.id], LABELS[member.id] = member, member.label
    if member.id not in BODIES:
        BODIES.append(member.id)
    _changed()


def unregister(name: str) -> None:
    MEMBERS.pop(name, None)
    LABELS.pop(name, None)
    if name in BODIES:
        BODIES.remove(name)
    _changed()


def watch(rebuild: Callable[[], None]) -> None:
    """有的模块要按成员名单预先算好一些东西（认点名的规则、设置的默认值）。名单一变就重算；登记时先算一次。"""
    _watchers.append(rebuild)
    rebuild()


def _changed() -> None:
    for rebuild in _watchers:
        rebuild()


def spoken() -> dict[str, str]:
    """点名时写的名字（一律小写）→ 成员的 id。"""
    return {name.lower(): m.id for m in MEMBERS.values() for name in (m.label, *m.names)}


register(Member(
    "claude", "Claude", cli="Claude Code", source="https://claude.ai/install.ps1", login=("auth", "login"), logout=("auth", "logout"), polled=True,
    account="用你的 Claude 订阅账号登录。", manual=("irm https://claude.ai/install.ps1 | iex", "claude  （打开后按提示登录订阅账号；用 npm 装的写成 claude.cmd）"),
    forte="写代码和长篇写作。它的额度要留给协作开发，除非用户点了它的名，否则不要交给它"))
register(Member(
    "gpt", "GPT", cli="Codex", source="https://chatgpt.com/codex/install.ps1", login=("login",), logout=("logout",), polled=True,
    account="用你的 ChatGPT 账号登录。", manual=("npm.cmd install -g @openai/codex", "codex.cmd login"),
    forte="数学、逻辑推理、查漏洞、挑错"))
register(Member(
    "gemini", "Gemini", eyes=True, cli="Antigravity（agy）", source="https://antigravity.google/cli/install.ps1", login=("login",), logout=("logout",),
    account="用你的 Google 账号登录。", manual=("irm https://antigravity.google/cli/install.ps1 | iex", "agy  （打开后用 Google 账号登录）"),
    forte="看图片，通读长文档、多份文件或整个项目"))
register(Member(
    # 千问的命令行（Qwen Code，Apache-2.0）。它没有登录和退出的命令：登录是打开它自己的窗口，在里面输入 /auth。
    "qwen", "千问", names=("Qwen", "通义千问", "通义"), cli="Qwen Code", optional=True, effort=False, meter=False, color=("#7a6420", "#ead9a3"),  # 颜色取立绘上的金色镶边：她的蓝紫色头发和 Gemini、DeepSeek 太像
    source="https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1",
    account="登录在千问自己的窗口里做：打开后输入 /auth，选一种登录方式。国内用“切换供应商”里带“中国”的那几项，填的是国内平台的 key。",
    manual=("irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex", "qwen  （打开后输入 /auth，选一种登录方式）"),
    forte="写代码和读项目，中文表达好",
    defaults={"enabled": False, "idle_timeout_s": 300}))
# 千问的有些登录方式（比如 Token Plan）里除了千问自己的型号，还带别家的。别家各算一个独立的成员：
# 程序和登录借千问的，型号、会话记录各用各的（见 bodies.Qwen），审查时也算不同的厂家。额度是同一份，一家用完大家一起歇（见 governor）。
_BORROWED = dict(cli="Qwen Code", optional=True, effort=False, meter=False, shares="qwen", source=MEMBERS["qwen"].source, manual=MEMBERS["qwen"].manual,
                 defaults={"enabled": False, "idle_timeout_s": 300})
register(Member(
    "glm", "智谱", names=("GLM", "智谱清言", "Zhipu"), family=("glm",), color=("#3f6f8f", "#9cc7e6"), **_BORROWED,  # 立绘是黑白两色，取她衣饰上的冰蓝
    account="和千问共用同一个命令行和登录：千问那一行装好、登录好，而且你的登录方式里带智谱的型号（glm 开头），它就能用。",
    forte="写代码、读项目都能做，适合当另一家来审查"))
register(Member(
    # DeepSeek 原来只靠 API key 做预检和杂活（见 router.py），那一份不变。这里登记的是它“能动手”的那一面：千问的登录方式里带它的型号时才有。
    "deepseek", "DeepSeek", names=("深度求索",), family=("deepseek",), **_BORROWED,
    account="借千问的命令行动手干活。千问的命令行里要有它的型号：千问的套餐里带的，或者你在千问的窗口里 /auth →“第三方供应商”里用 DeepSeek 自己的 key 加的（那样花的是你 DeepSeek 账户里的余额）。只做预检和杂活的话，在星枢里填它的 key 就行，不用这一项。",
    forte="推理和写代码，适合量大的活"))
register(Member(
    # Kimi 也借千问的命令行，但 key 是她自己的（Kimi 开放平台）：在千问的窗口里 /auth → 第三方供应商 → Kimi 加进去。所以额度单独算。
    "kimi", "Kimi", names=("月之暗面", "Moonshot"), family=("kimi", "moonshot"), wallet="kimi", color=("#4b4a8f", "#c3c1ff"), **_BORROWED,
    account="借千问的命令行，用她自己的 key：在千问的窗口里输入 /auth，选“第三方供应商”里的 Kimi，把 Kimi 开放平台的 key 粘贴进去。加好以后她的型号（kimi 开头）就归她。额度是她自己的那一份，和千问的套餐分开。",
    forte="长文档和长对话，写代码、读项目都能做"))
