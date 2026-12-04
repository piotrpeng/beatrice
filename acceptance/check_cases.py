#!/usr/bin/env python3
"""用例清单和代码里的用例编号一一对应，清单里同一个编号不能出现两次；
新加的行要写明为什么下层测不到（见用例清单开头）。"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).parent
ID = r"[A-Z]-\d{2,}"

# 这些编号及以前的行是定规则之前写的，不查标签
LEGACY = {"A": 6, "B": 3, "C": 25, "D": 2275, "F": 15, "G": 7, "I": 6, "K": 13, "M": 1, "N": 5,
          "O": 3, "P": 4, "R": 2, "S": 8, "T": 24, "U": 6, "W": 1172, "X": 15}
LAB_WHY = ("[跨进程]", "[线协议]", "[隔离]", "[凭证]", "[审批]", "[引擎接线]", "[部署]", "[真模型]")
DESKTOP_WHY = ("[主进程]", "[IPC]", "[原生弹窗]", "[窗口]", "[跨窗口]")
ROW = re.compile(rf"^\| ({ID}) \|(.*)\| ([^|\n]+) \|$", re.M)


def rows() -> list[tuple[str, str, str, bool]]:
    """(编号, 内容, 档, 是否桌面)"""
    text = (ROOT / "用例清单.md").read_text(encoding="utf-8")
    desktop_from = text.index("\n## 二、桌面")
    return [(m[1], m[2], m[3].strip(), m.start() > desktop_from) for m in ROW.finditer(text)]


def coded() -> set[str]:
    found: set[str] = set()
    for path in ROOT.rglob("*"):
        if path.suffix in {".py", ".ts", ".mjs"} and "node_modules" not in path.parts:
            found |= set(re.findall(rf"""case\(\s*["']({ID})["']""", path.read_text(encoding="utf-8")))
    return found


def why_missing(case: str, body: str, tier: str, desktop: bool) -> str | None:
    prefix, num = case.split("-")
    if int(num) <= LEGACY.get(prefix, 0):
        return None
    allowed = DESKTOP_WHY if desktop else LAB_WHY
    if not any(t in body for t in allowed):
        return f"没写为什么下层测不到，从 {' '.join(allowed)} 里选一个标上"
    if re.search(r"\[(双|A/S)\]", body):
        return "[双] / [A/S] 要写出代码在哪分叉，如 [双:env注入]、[A/S:路径换算]"
    if not desktop and tier.startswith("快") and not any(t in body for t in ("[假模型]", "[无对话]")):
        return "lab 快档用例要么用假模型 [假模型]，要么不开对话 [无对话]；要真模型的放周档"
    return None


def main() -> int:
    listed = rows()
    ids = [r[0] for r in listed]
    bad = 0
    # 并行会话各自从自己那份清单取「下一个空号」，合回后可能撞号
    for i in sorted({i for i in ids if ids.count(i) > 1}):
        print(f"清单里编号重复: {i}（rebase 后改成下一个空号）")
        bad += 1
    want, have = set(ids), coded()
    for i in sorted(want - have):
        print(f"清单里有、代码里没有: {i}（单测能测到的不进清单）")
        bad += 1
    for i in sorted(have - want):
        print(f"代码里有、清单里没有: {i}")
        bad += 1
    for case, body, tier, desktop in listed:
        if problem := why_missing(case, body, tier, desktop):
            print(f"{case}: {problem}")
            bad += 1
    print(f"清单 {len(want)} 条，已实现 {len(want & have)} 条")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
