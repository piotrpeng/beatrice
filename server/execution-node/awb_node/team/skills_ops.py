"""控制面调过来的 Skills 管理操作（含「从数字员工工位复制」）。

参数里的 ``user_id`` 是数字员工的 ``users.id``（控制面已鉴权，节点管理票）：

- ``team_skill_list_local``：它个人目录里已有的 skill（``~/.claude/skills``、``~/.codex/skills``、``~/.agents/skills``）。
  ``team-*`` 是团队空间 Skills 落下来的，不列
- ``team_skill_read_local`` ``{path}``：读一个 skill 目录的 SKILL.md 和支持文件做快照。路径解析复用桌面技能面板那套
  （``_resolve_personal_skill_path``：只许它 HOME 下的个人技能目录，symlink 逃出 HOME 的拒绝）
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Callable

from awb_common.node_ops import NodeOpsError

#: (目录, provider)：provider 照 Multica 的运行时名
_LOCAL_DIRS = ((".claude/skills", "claude"), (".codex/skills", "codex"), (".agents/skills", "agents"))
#: 照控制面导入上限：单文件 1 MiB、合计 8 MiB、最多 256 个
MAX_FILE_BYTES = 1 << 20
MAX_TOTAL_BYTES = 8 << 20
MAX_FILES = 256


def admin_handlers(node_ops: Any) -> dict[str, Callable[[dict[str, Any]], Any]]:
    from awb_node.workspace import fs as fsmod

    def home_of(params: dict[str, Any]) -> Path:
        if not str(params.get("user_id") or "").strip():
            raise NodeOpsError("user_id required", "bad_params")
        op = node_ops._operator({"user_id": params["user_id"]})  # noqa: SLF001
        return Path(op.home_dir) if getattr(op, "home_dir", None) else Path(op.personal_root) / "home"

    def list_local(params: dict[str, Any]) -> Any:
        home = home_of(params)
        seen: set[str] = set()
        skills: list[dict[str, Any]] = []
        for rel, provider in _LOCAL_DIRS:
            for item in fsmod._scan_skill_dirs(home / rel, "user"):  # noqa: SLF001
                skill_dir = Path(item["path"]).parent
                real = os.path.realpath(skill_dir)
                if item["name"].startswith("team-") or real in seen:
                    continue
                seen.add(real)
                skills.append({"name": item["name"], "description": item.get("description") or "",
                               "provider": provider, "path": f"{rel}/{item['name']}"})
        return {"skills": skills}

    def read_local(params: dict[str, Any]) -> Any:
        home = home_of(params)
        raw = str(params.get("path") or "").strip()
        try:
            # 相对路径按 HOME 拼成绝对路径再交给它校验（它对相对路径做 lstrip("./") 会吃掉 .agents 的点）
            root = fsmod._resolve_personal_skill_path(  # noqa: SLF001
                raw if raw.startswith("/") or not raw else str(home / raw), personal_root=None, home_dir=home)
        except fsmod.FsError as error:
            raise NodeOpsError(error.message, error.code) from error
        main = next((root / n for n in ("SKILL.md", "skill.md") if (root / n).is_file()), None)
        if not root.is_dir() or main is None:
            raise NodeOpsError("not a skill directory (no SKILL.md)", "not_found")
        home_r = home.resolve()
        files: list[dict[str, str]] = []
        total = 0
        for path in sorted(root.rglob("*")):
            rel = path.relative_to(root).as_posix()
            if any(seg.startswith(".") or seg == "__MACOSX" for seg in rel.split("/")) or path == main:
                continue
            real = path.resolve()
            # 支持文件也可能是 symlink：逃出它 HOME 的不读
            if not real.is_file() or not real.is_relative_to(home_r) or real.stat().st_size > MAX_FILE_BYTES:
                continue
            try:
                content = real.read_text(encoding="utf-8")
            except (UnicodeDecodeError, OSError):
                continue  # 二进制资源跳过
            total += len(content.encode("utf-8"))
            if len(files) >= MAX_FILES or total > MAX_TOTAL_BYTES:
                raise NodeOpsError("skill is too large to copy", "too_large")
            files.append({"path": rel, "content": content})
        rel_root = root.relative_to(home_r).as_posix()
        provider = next((p for rel, p in _LOCAL_DIRS if rel_root.startswith(f"{rel}/")), "")
        return {"name": root.name, "provider": provider, "path": rel_root,
                "content": main.read_text(encoding="utf-8", errors="replace"), "files": files}

    return {"team_skill_list_local": list_local, "team_skill_read_local": read_local}
