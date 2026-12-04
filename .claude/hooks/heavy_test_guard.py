#!/usr/bin/env python3
"""PreToolUse hook：拦下会拖垮共用节点的重测试，命令里带 ALLOW_FULL=1 才放行。

规则正文见 AGENTS.md「在哪跑」。从 stdin 读 hook 输入，拦截时 exit 2，并把原因写到 stderr 交给模型。
"""
import json
import re
import sys

ESCAPE = "ALLOW_FULL=1"
HINT = (
    "只在动 server/** 目录结构、改共用基建 / 测试基建、schema / 协议、发版前才跑；"
    f"确属这些场景，在命令里加 {ESCAPE} 重跑，并在汇报里写明理由。规则见 AGENTS.md「在哪跑」。"
)

_PYTEST = re.compile(r"python3?\s+-m\s+pytest\b|(?:^|[;&|(]|\s-c\s+['\"])\s*(?:\w+=\S*\s+)*pytest\b")
_PYTEST_TARGET = re.compile(r"\.py\b|::|\btests/[^\s'\";&|]+")
_TYPECHECK = re.compile(r"\brun\b[^;&|]*\btypecheck\b")
_CD = re.compile(r"\bcd\s+([^\s;&|]+)")


def reason(command: str, cwd: str) -> str | None:
    if ESCAPE in command:
        return None
    if _PYTEST.search(command) and not _PYTEST_TARGET.search(command):
        return "不带测试文件路径的 pytest 会跑全量。"
    cds = _CD.findall(command)
    where = cds[-1] if cds else cwd
    at_client_root = "--filter" not in command and where.rstrip("/").endswith("client")
    if re.search(r"\btest:all\b", command) or (re.search(r"\btest:unit\b", command) and at_client_root):
        return "会跑客户端全仓单测。"
    if _TYPECHECK.search(command) or re.search(r"\btsc\b", command):
        if "desktop" in command or "desktop" in where:
            return "desktop 全包类型检查峰值约 6 GB。"
        if _TYPECHECK.search(command) and (
            re.search(r"--filter\s+['\"]?\*", command) or at_client_root
        ):
            return "不带 --filter 的类型检查会把所有包（含 desktop）一起检查。"
    if "ACC_WEEKLY=1" in command:
        return "周档用例要跑真模型、很慢。"
    if "desktop_test.sh" in command and "ACC_CASE=" not in command:
        return "不带 ACC_CASE 的 desktop_test.sh 会跑整套桌面用例。"
    return None


def main() -> int:
    data = json.load(sys.stdin)
    command = str((data.get("tool_input") or {}).get("command") or "")
    why = reason(command, str(data.get("cwd") or ""))
    if why is None:
        return 0
    print(f"已拦下：{why}{HINT}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
