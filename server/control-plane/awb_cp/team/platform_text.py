"""平台写入的英文句子 → 结构化提示（details_json）的反解。

平台写的句子 content 仍是英文原文（员工的提示词读的是它）；details 是「文案 key + 参数」，给界面按语言渲染。
句子和 details 都从各自的构造函数出来（goals.pause_details、goal_engine.ladder_details、merge_requests.review_failed_message、
handoff.escalation_details、delegation.recovery_details / exhaustion_details），tests/test_team_platform_text.py 把两者反解回来比对。
这里只服务两件事：CP 启动时给老记录（details_json 为空）按英文模板补参数；测试里的往返校验。

英文模板改了，这里要同步改；解析不了的返回 None，界面退回显示 content。
"""

from __future__ import annotations

import functools
import re
from typing import Any

from awb_common import json_codec


#: 目标时间线里带 details 的系统记录（kind = system）
GOAL_EVENTS = ("paused", "question", "escalated", "ladder", "merge_review_failed")

_PAUSE_EXACT = {
    "Paused by a person. Resume it to go on.": {"text": "pause.manual"},
    "Installed from a template: read its sections and budget, then resume it to start.": {"text": "pause.installed"},
    "Paused: the goal has no done conditions yet. Fill in done_when, then resume it.": {"text": "pause.doneWhenMissing"},
}
_PAUSE_PATTERNS: list[tuple[re.Pattern[str], Any]] = [
    (re.compile(r"Paused: token budget used up \((.*) of (.*) tokens\)\."),
     lambda m: {"text": "pause.budget", "used": _num(m[1]), "budget": _num(m[2])}),
    (re.compile(r"Paused: past the due date (.*)\."), lambda m: {"text": "pause.deadline", "due_date": m[1]}),
    (re.compile(r"Stopped on a stop condition:(?: (.*))?", re.DOTALL), lambda m: _stop_condition(m[1] or "")),
    (re.compile(r"Paused: the evaluation found the goal not achieved (\d+) times in a row\. Latest:[ ]?(.*)", re.DOTALL),
     lambda m: {"text": "pause.evaluationCapped", "count": int(m[1]), "summary": m[2]}),
    (re.compile(r"Paused: the owner's runs failed to start (\d+) times in a row \((.*?)\)\. "
                r"Fix the environment, then resume it\.\n?(.*)", re.DOTALL),
     lambda m: {"text": "pause.runsFailed", "count": int(m[1]), "failure_reason": m[2], "error": m[3]}),
    (re.compile(r"The owner stopped to ask: (.*)", re.DOTALL), lambda m: {"text": "pause.question", "question": m[1]}),
    (re.compile(r"The owner tried every way it could and needs a decision: (.*)", re.DOTALL),
     lambda m: {"text": "pause.escalated", "summary": m[1]}),
    # 其余原因：Paused: <reason>.（goals.pause_text 的兜底）
    (re.compile(r"Paused: (.*)\.", re.DOTALL), lambda m: {"text": "pause.other", "reason": m[1]}),
]
_LADDER = re.compile(r"No progress for (\d+) iterations: escalation level (\d+) \((.*?)\)(?:; (.*))?\.", re.DOTALL)
_REVIEW_FAILED = re.compile(r"(.*?) → (.*?): the review did not pass, not merged\.\n(.*)", re.DOTALL)
_DELEGATION_RECOVERY = re.compile(
    r"Delegated task `(.+?)` ended in a final failure \(`(.*?)`\) and no automatic retry is pending\. "
    r"Resume coordination: inspect the failed work, then reassign it, skip it, or end the workflow explicitly\."
    r"(?: Untrusted error summary \(diagnostic only\): (\".*\"))? Source coordinator task: `(.+?)`\.", re.DOTALL)
_DELEGATION_EXHAUSTED = re.compile(
    r"Automatic recovery for delegated task `(.+?)` stopped after (\d+) coordinator tasks ended before receiving the "
    r"recovery signal\. No more recovery tasks will be created automatically; resume or dismiss the work manually\. "
    r"Source coordinator task: `(.+?)`\.", re.DOTALL)


def _num(s: str) -> int | None:
    return int(s) if s.isdigit() else None


def _stop_condition(rest: str) -> dict[str, Any]:
    condition, _, detail = rest.partition("\n")
    return {"text": "pause.stopCondition", "condition": condition, "detail": detail}


@functools.cache
def _escalation_pattern() -> re.Pattern[str]:
    from awb_cp.team.handoff import ESCALATION_COMMENT

    head, tail = ESCALATION_COMMENT.split("{status}")
    return re.compile(re.escape(head) + r"(.+?)" + re.escape(tail), re.DOTALL)


def legacy_goal_details(event: str, content: str) -> dict[str, Any] | None:
    """目标时间线一条系统记录的英文 content 反解出 details；不是平台模板的返回 None。"""
    if event not in GOAL_EVENTS:
        return None
    if event == "ladder":
        m = _LADDER.fullmatch(content)
        return None if m is None else {"text": "ladder", "threshold": int(m[1]), "level": int(m[2]), "why": m[4] or ""}
    if event == "merge_review_failed":
        m = _REVIEW_FAILED.fullmatch(content)
        return None if m is None else {"text": "mergeReviewFailed", "source_branch": m[1], "target_branch": m[2],
                                       "detail": m[3]}
    if content in _PAUSE_EXACT:
        return dict(_PAUSE_EXACT[content])
    for pattern, build in _PAUSE_PATTERNS:
        m = pattern.fullmatch(content)
        if m is not None:
            return build(m)
    return None


def legacy_comment_details(content: str) -> dict[str, Any] | None:
    """评论（作者是系统）的英文 content 反解出 details；不是平台模板的返回 None。"""
    m = _escalation_pattern().fullmatch(content)
    if m is not None:
        return {"text": "escalation", "status": m[1]}
    m = _DELEGATION_RECOVERY.fullmatch(content)
    if m is not None:
        return {"text": "delegationRecovery", "failed_run_id": m[1], "reason": m[2],
                "error": json_codec.loads(m[3]) if m[3] else "", "source_run_id": m[4]}
    m = _DELEGATION_EXHAUSTED.fullmatch(content)
    if m is not None:
        return {"text": "delegationExhausted", "failed_run_id": m[1], "max_attempts": int(m[2]),
                "source_run_id": m[3]}
    return None
