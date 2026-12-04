"""引擎标识的唯一真源。

两个角色（控制面 / 执行节点）都要判「这条记录属于哪个引擎」：CP 按 engine 分模型
目录桶，执行节点按 engine 决定 spawn 哪个 daemon。各写一份的话，一边加了新引擎另一边
不知道，失败方式是静默落到 claude 分支而不是报错。
"""

from __future__ import annotations

ENGINE_CLAUDE = "claude"
ENGINE_CODEX = "codex"
VALID_ENGINES = (ENGINE_CLAUDE, ENGINE_CODEX)
DEFAULT_ENGINE = ENGINE_CLAUDE

__all__ = ["ENGINE_CLAUDE", "ENGINE_CODEX", "VALID_ENGINES", "DEFAULT_ENGINE"]
