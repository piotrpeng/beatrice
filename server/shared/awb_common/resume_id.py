from __future__ import annotations

from typing import Any


def is_real_claude_resume_id(resume: Any) -> bool:
    if not isinstance(resume, str):
        return False
    value = resume.strip()
    if not value:
        return False
    if value.startswith(("resume_", "awb:", "usage:")):
        return False
    return value not in {"<pending>", "pending", "new"}


def normalize_claude_resume_id(resume: Any) -> str | None:
    if not is_real_claude_resume_id(resume):
        return None
    return str(resume).strip()


def is_real_codex_resume_id(resume: Any) -> bool:
    """Codex 的 resume 标识是 threadId(app-server ``thread/resume`` 的入参，即
    桌面侧的 ``sdkSessionId``），不是 Claude CLI ``--resume <uuid>`` 那套调用口径
    —— 但同样需要把 AWB 内部占位符过滤掉：codex 侧 sdkSessionId 未就绪时同样回落
    ``'<pending>'``（``agents/codex/index.ts`` 的 ``get id()``），其余占位前缀/字面量
    是 AWB 会话桥自己的约定，与 Claude 共用。
    """
    if not isinstance(resume, str):
        return False
    value = resume.strip()
    if not value:
        return False
    if value.startswith(("resume_", "awb:", "usage:")):
        return False
    return value not in {"<pending>", "pending", "new"}


def normalize_codex_resume_id(resume: Any) -> str | None:
    if not is_real_codex_resume_id(resume):
        return None
    return str(resume).strip()
