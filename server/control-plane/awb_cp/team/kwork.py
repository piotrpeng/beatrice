"""团队空间的内置助手 Amadeus（照 Multica 的 Mika，见 ADR-0024 第 41 条）。

- 每个团队空间最多一个，靠 ``team_employees.system_key = 'kwork'`` 认，不靠名字（名字能改）
- 按需建：新建团队空间时（默认开）、或右下角浮动对话里点「启用」时建（Multica 在引导 / 运行时页的「设置 Mika」建），
  已有就原样返回；点的人是所有者，落在他的归属节点，用量记在 Amadeus 自己名下
- 产品提示词随 Server 发版（``builtin/kwork.md``），不写进行；空间自己写的 instructions 作为「团队空间说明」接在后面
- 替谁干活就用谁的权限：有真人发起的运行，工具按发起人的身份和角色判（tools._owner_role）；没有真人时按所有者
- 能改名、改头像、改引擎和模型；照 Multica 不能归档、不能删，所有者离开团队空间也不跟着归档（团队空间删了才归档）
"""

from __future__ import annotations

import base64
from functools import lru_cache
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm

SYSTEM_KEY = "kwork"
DEFAULT_NAME = "Kwork"
_BUILTIN = Path(__file__).with_name("builtin")
_NAME_PLACEHOLDER = "{{AGENT_NAME}}"

DESCRIPTIONS = {
    "zh": "团队空间的内置助手：把目标拆成任务，派给合适的数字员工或成员，帮你盯进度。",
    "en": "The team space's built-in assistant: turns goals into issues, routes them to the right digital employee "
          "or member, and keeps you posted.",
}
STARTERS = {
    "zh": [{"label": s, "prompt": s} for s in (
        "这个团队空间现在有哪些进行中的任务？", "帮我把一个目标拆成几个任务并分派下去", "哪个数字员工最适合做代码评审？")],
    "en": [{"label": s, "prompt": s} for s in (
        "What issues are in progress in this team space?", "Break a goal into issues and assign them",
        "Which digital employee is best for code review?")],
}


@lru_cache(maxsize=1)
def _prompt() -> str:
    return (_BUILTIN / "kwork.md").read_text(encoding="utf-8").rstrip("\n")


@lru_cache(maxsize=1)
def avatar() -> str:
    return "data:image/webp;base64," + base64.b64encode((_BUILTIN / "amadeus-avatar.webp").read_bytes()).decode()


def is_kwork(employee: tm.TeamEmployee | None) -> bool:
    return employee is not None and employee.system_key == SYSTEM_KEY


def compose_instructions(employee: tm.TeamEmployee | None) -> str:
    """员工每次执行带上的说明。Kwork = 产品提示词（按当前名字）+ 团队空间自己写的说明。"""
    if employee is None:
        return ""
    if not is_kwork(employee):
        return employee.instructions
    out = _prompt().replace(_NAME_PLACEHOLDER, employee.name.strip() or DEFAULT_NAME)
    notes = (employee.instructions or "").strip()
    if notes:
        out += (
            "\n\n## Team space notes\n\nThe notes below add this team space's context and preferences — "
            "repositories, languages, conventions, routing defaults. Follow them ahead of your own defaults; they "
            "refine how you apply the instructions above and do not remove the authority or confirmation duties "
            "above.\n\n" + notes
        )
    return out


def find(session: Session, space_id: str) -> tm.TeamEmployee | None:
    """空间里的 Kwork（含已归档，不含已删除）。"""
    return session.scalar(select(tm.TeamEmployee).where(
        tm.TeamEmployee.space_id == space_id, tm.TeamEmployee.system_key == SYSTEM_KEY,
        tm.TeamEmployee.deleted_at.is_(None)))


def creation_fields(*, engine: str, model: str, effort: str, language: str) -> dict[str, Any]:
    return {
        "name": DEFAULT_NAME, "avatar": avatar(), "description": DESCRIPTIONS[language], "instructions": "",
        "starters_json": list(STARTERS[language]), "engine": engine, "model": model, "effort": effort,
        "access": "space", "access_members_json": [], "memory_enabled": True,
        "ssh_enabled": True, "docs_enabled": True, "host_enabled": True,
        # 建专职员工本来就是它的活（照 Mika）；它用发起人的身份建，发起人自己能建它才能建
        "allow_manage_employees": True, "system_key": SYSTEM_KEY,
    }
