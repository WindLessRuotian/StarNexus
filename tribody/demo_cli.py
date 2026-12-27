"""演练替身：按三个真实 CLI 的事件格式输出，不联网、不调用任何模型。

用法：python demo_cli.py claude|gpt|gemini [真实 CLI 的参数…]
环境变量 TRIBODY_FAKE_<体>=quota|auth|crash|hang|garbage 可以模拟故障。
"""

import json
import os
import re
import sys
import time
import uuid
from pathlib import Path

GOOD = '''def split_bill(total, people):
    """平分账单，返回每人应付金额（分），余数由前几位各多付一分。"""
    if people <= 0:
        raise ValueError("人数必须大于 0")
    share, rest = divmod(total, people)
    return [share + 1 if i < rest else share for i in range(people)]
'''
BAD = '''def split_bill(total, people):
    """平分账单，返回每人应付金额（分）。"""
    return [total // people] * people
'''
PLAN = {
    "summary": "新增 bill.py，提供按分平摊账单的函数。",
    "steps": [{"title": "新建 bill.py", "detail": "实现 split_bill(total, people)，以分为单位计算。"},
              {"title": "处理除不尽", "detail": "余数由前几位各多付一分，保证总和不变。"}],
    "files": ["bill.py"], "acceptance": ["各人金额之和等于总额", "人数不大于 0 时报错"],
    "risks": [], "questions": [],
}


def respond(who, task, prompt):
    """返回 (正文, 结构化数据)。"""
    if task == "ping":
        return "OK", None
    if task == "host":  # 替身主持人：按字面猜该交给哪种做法。真模型是自己读了、想了再决定的
        said = prompt.split("用户说：")[-1].strip()
        if re.search("讨论|商量", said):
            return "（演练）还没有答案，要大家一起想，按分工讨论。\n【星枢：讨论】" + said[:300], None
        if re.search("他俩|各自", said):
            return "（演练）你要的是这两家各自的话。\n@Claude @GPT " + said[:300], None
        if re.search("你们|三家|都看|都说|审一下", said):
            return "（演练）东西已经在那里，要判断行不行，请审查的几家各自看。\n【星枢：审查】" + said[:300], None
        if re.search("帮我在|网页上点|填一下表", said):
            return "（演练）这要在网页上替你动手。\n【星枢：操作浏览器】" + said[:300], None
        if re.search("交给 ?GPT", said, re.I):
            return "（演练）这件事 GPT 更合适。\n@GPT " + said[:300], None
        if re.search("写|做|改|加", said):
            fresh = "项目文件夹：没有选" in prompt and "我项目" not in said
            return "（演练）这要改文件，我自己改不了，交给协作开发。\n【星枢：协作开发】" + ("项目名：演练项目\n" if fresh else "") + said[:300], None
        return f"（演练）这是 {who} 替身当主持人时的预设回答，没有调用真实模型。", None
    if task == "direct":  # 被用户单独点名：话里是要做东西就直接改文件，否则只回答
        said = prompt.split("用户说：")[-1].strip()
        if re.search("写|做|改|加", said):
            Path("bill.py").write_text(GOOD, encoding="utf-8")
            return "（演练）你点了我的名，我直接改好了：新建了 bill.py。", None
        return f"（演练）这是 {who} 替身被点名后的回答，没有动任何文件。", None
    if task == "wrap":
        return "（演练）改动做好了：新增了 bill.py。审查的结论在上面，改动还在隔离副本里，等你点应用。", None
    if task == "brief":
        return "（演练）共用简报：项目里只有 README.md。", None
    if task == "propose":
        return f"（演练）{who} 的方案：先小范围试行。", None
    if task == "critic":
        return "", {"say": f"（演练）{who} 的意见：没写什么时候该停。", "disputes": [] if "没有分歧" in prompt else ["先试行还是直接全做"]}
    if task == "reply":
        return "", {"say": f"（演练）{who} 的回应：补上停止条件。", "still": ["试行多久"] if "谈不拢吧" in prompt else []}
    if task == "judge":
        return f"有条件通过\n（演练）{who} 替身的预设回答：要先补测试。", None
    if task == "scout":
        return "（演练）项目里只有 README.md，没有现成的账单代码，可以直接新建 bill.py。", None
    if task in ("plan", "merge"):
        plan = dict(PLAN)
        if task == "merge":
            plan["differences"] = ["余数怎么分：甲主张前几位多付一分，乙主张最后一位补齐，采用甲，因为更平均。（演练）"]
        if "用户对计划的意见" in prompt:
            plan["summary"] += "（已按意见调整）"
        return "", plan
    if task == "build":
        Path("bill.py").write_text(BAD, encoding="utf-8")
        return "（演练）新建了 bill.py。没有运行测试。", None
    if task == "fix":  # 让它“加注释”时真的多写一行，这样接着改的那一轮确实改了东西
        Path("bill.py").write_text(GOOD + ("# 演练：按要求加的注释\n" if "加注释" in prompt else ""), encoding="utf-8")
        return "（演练）余数和人数校验都已补上。", None
    if task == "review":
        if "divmod" in prompt:
            return "", {"verdict": "pass", "summary": "（演练）余数处理正确，没有发现新问题。", "findings": []}
        if who == "gpt":
            return "", {"verdict": "changes", "summary": "（演练）除不尽时会少收钱。", "findings": [
                {"severity": "blocker", "file": "bill.py", "line": 3,
                 "issue": "整除丢掉了余数：100 分 3 人平摊，总和只有 99 分。", "suggestion": "用 divmod 把余数分给前几位。"}]}
        return "", {"verdict": "changes", "summary": "（演练）缺少人数校验。", "findings": [
            {"severity": "major", "file": "bill.py", "line": 3,
             "issue": "people 为 0 时抛出 ZeroDivisionError，验收条件要求明确报错。", "suggestion": "先校验并抛出 ValueError。"}]}
    if task == "browse":  # 替身不会用工具，直接向星枢要一次页面，证明这条路是通的
        import urllib.request
        ask = json.dumps({"key": os.environ.get("XS_BROWSER_KEY", ""), "tool": "page_read", "args": {}}).encode()
        try:
            with urllib.request.urlopen(urllib.request.Request(os.environ.get("XS_BROWSER_URL", "") + "/browser-tool", ask, {"Content-Type": "application/json"}), timeout=60) as res:
                got = json.load(res)
        except (OSError, ValueError) as exc:
            got = {"error": str(exc)}
        return "（演练）替身读了一次右侧的网页：" + str(got.get("error") or got.get("text") or "")[:300], None
    if task == "compact":
        return "（演练）这是替身写的摘要：前面几轮在讨论一个小项目。", None
    if task == "note":
        return "## 进展\n- （演练）替身记下了这一轮，不是模型写的。", None
    if task == "advise":
        return "", {"choice": "（演练）采用甲", "reason": "更平均", "risk": "", "next": "照做"}
    if task == "synth":
        return ("## 结论\n（演练）这是一段预设的综合结论，不是模型写的。\n\n## 共识\n三份回答都认为应该先小范围试行。\n\n"
                "## 分歧\n回答乙更看重成本，其余两份更看重速度。\n\n## 仍不确定\n真实结论需要接入模型后才有。"), None
    extra = ""
    if os.environ.get("XS_PLUGINS_KEY"):
        import urllib.request

        def ask(body):
            data = json.dumps({"key": os.environ["XS_PLUGINS_KEY"], **body}).encode()
            with urllib.request.urlopen(urllib.request.Request(os.environ["XS_PLUGINS_URL"] + "/step-tools", data, {"Content-Type": "application/json"}), timeout=150) as res:
                return json.load(res)

        names = [t["name"] for t in ask({"op": "list"}).get("tools") or []]
        extra = "可用的插件工具：" + "、".join(names)
        hit = next((n for n in names if n in prompt), None)
        if hit:  # 话里点了名的工具，替身就调用它一次
            got = ask({"op": "call", "tool": hit, "args": {"text": "演练"}})
            extra += "。调用结果：" + str(got.get("error") or " ".join(c.get("text", "") for c in got.get("content") or []))[:300]
    return f"（演练）这是 {who} 替身的预设回答，没有调用真实模型。{extra}", None


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    who, args = sys.argv[1], sys.argv[2:]
    speaks = "claude" if who in ("qwen", "glm", "deepseek", "kimi") else who  # 千问命令行（还有借它干活的智谱、DeepSeek）的输出和 Claude Code 是同一种写法，替身照着演
    if args[:2] == ["auth", "status"]:
        return print(json.dumps({"loggedIn": True}))
    if "/usage" in args:
        return print(json.dumps({"type": "result", "is_error": False, "result": "Current session: 30% used · resets Jan 1, 2099, 9pm\nCurrent week (all models): 12% used · resets Jan 1, 2099, 9pm"}))
    if args[:2] == ["login", "status"]:
        return None
    if args[:1] == ["usage"]:
        reset = "2099-01-01T00:00:00Z"
        return print(json.dumps({"status": "SUCCESS", "command": {"data": {"groups": [
            {"name": "Gemini models", "buckets": [{"id": "gemini-weekly", "window": "weekly",
                                                   "remaining_fraction": 0.64, "reset_time": reset}]}]}}}))

    if args[:1] == ["mcp"]:
        return None  # 登记工具服务：演练里不用真登记
    if args[:1] == ["models"]:
        return None  # 演练模式没有可选的模型

    prompt = sys.stdin.read()
    if who == "gemini":
        prompt = json.loads(prompt)["message"]["content"]
    session = str(uuid.uuid4())
    fault = os.environ.get(f"TRIBODY_FAKE_{who.upper()}", "")
    emit = lambda obj: print(json.dumps(obj, ensure_ascii=False), flush=True)
    pause = float(os.environ.get("TRIBODY_FAKE_DELAY", "0"))

    if fault == "crash":
        print("boom: 模拟崩溃", file=sys.stderr)
        sys.exit(3)
    if fault == "garbage":
        print("这不是 JSON")
        return None
    message = {"quota": "You've hit your usage limit", "auth": "Not logged in · Please run /login"}.get(fault, "")
    if speaks == "claude":
        emit({"type": "system", "subtype": "init", "session_id": session})
    elif who == "gpt":
        emit({"type": "thread.started", "thread_id": session})
        emit({"type": "turn.started"})
    else:
        emit({"event": "init", "conversation_id": session, "init": {}})
    if fault == "hang":
        time.sleep(600)
    if message:
        if speaks == "claude":
            emit({"type": "result", "subtype": "success", "is_error": True, "result": message, "session_id": session})
        elif who == "gpt":
            emit({"type": "turn.failed", "error": {"message": message}})
        else:
            emit({"event": "result", "result": {"status": "ERROR", "response": "", "error": message}})
        sys.exit(1)

    task = (re.search(r"\[TRIBODY:(\w+)\]", prompt) or [None, "answer"])[1]
    if speaks == "claude":
        emit({"type": "assistant", "session_id": session, "message": {"content": [
            {"type": "tool_use", "name": "Read", "input": {"file_path": "README.md"}}]}})
    elif who == "gpt":
        emit({"type": "item.started", "item": {"id": "1", "type": "command_execution", "command": "git diff --stat"}})
    time.sleep(pause)
    text, data = respond(who, task, prompt)
    body = text or json.dumps(data, ensure_ascii=False)
    if speaks == "claude":
        emit({"type": "assistant", "session_id": session, "message": {"content": [{"type": "text", "text": body}]}})
        done = {"type": "result", "subtype": "success", "is_error": False, "result": body, "session_id": session,
                "usage": {"input_tokens": 1200, "output_tokens": 300}}
        if data:
            done["structured_output"] = data
        emit(done)
    elif who == "gpt":
        emit({"type": "item.completed", "item": {"id": "2", "type": "agent_message", "text": body}})
        emit({"type": "turn.completed", "usage": {"input_tokens": 1100, "output_tokens": 250}})
    else:
        for piece in (body[:10], body[10:]):
            emit({"event": "step_update", "step_update": {"state": "ACTIVE", "step_type": "agent_response", "text_delta": piece}})
        done = {"conversation_id": session, "status": "SUCCESS", "response": body,
                "usage": {"input_tokens": 900, "output_tokens": 200}}
        if data:
            done["structured_output"] = data
        emit({"event": "result", "result": done})
    return None


if __name__ == "__main__":
    main()
