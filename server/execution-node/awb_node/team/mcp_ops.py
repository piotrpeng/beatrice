"""控制面调过来的 MCP 查询：数字员工工位用户级配置里自带的 MCP（Multica runtime_mcp.go listRuntimeLocalMcpServers）。

- ``team_mcp_list_local`` ``{user_id, engine}``：Claude 读 ``$CLAUDE_CONFIG_DIR/.claude.json`` 的 ``mcpServers``，
  Codex 读 ``$CODEX_HOME/config.toml`` 的 ``mcp_servers``。只回名称、连接方式、是否启用，命令、参数、地址、
  请求头、环境变量一律不出节点（里面常带令牌）

文件在数字员工自己的树里、它能改：解析后的真实路径必须还在它的 personal root 下，指出去的 symlink 不读
（否则能借 root 读到别人的配置）。只读不写。
"""

from __future__ import annotations

import tomllib
from pathlib import Path
from typing import Any, Callable

from awb_common import json_codec
from awb_common.node_ops import NodeOpsError

#: 配置文件读取上限，超了当作没有
MAX_BYTES = 4 << 20


def _transport(entry: dict[str, Any]) -> str:
    kind = str(entry.get("type") or "").lower()
    if kind in ("local", "stdio"):
        return "stdio"
    if kind in ("remote", "http", "streamable-http"):
        return "http"
    if kind == "sse":
        return "sse"
    if "command" in entry:
        return "stdio"
    return "http" if "url" in entry else "unknown"


def summaries(servers: Any) -> list[dict[str, Any]]:
    if not isinstance(servers, dict):
        return []
    out = []
    for name, entry in servers.items():
        if not isinstance(entry, dict) or not str(name).strip():
            continue
        enabled = entry.get("enabled") if isinstance(entry.get("enabled"), bool) else True
        if entry.get("disabled") is True:
            enabled = False
        out.append({"name": str(name), "transport": _transport(entry), "enabled": enabled})
    return sorted(out, key=lambda s: s["name"].lower())


def read_inside(path: Path, root: Path) -> str | None:
    """``path`` 解析后在 ``root`` 里才读；不存在、指出去、太大都当没有。"""
    try:
        real = path.resolve()
        if not real.is_relative_to(root.resolve()) or not real.is_file() or real.stat().st_size > MAX_BYTES:
            return None
        return real.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def admin_handlers(node_ops: Any) -> dict[str, Callable[[dict[str, Any]], Any]]:
    from awb_common.isolation import claude_home_dir
    from awb_node.session.codex_host import codex_home_dir

    def list_local(params: dict[str, Any]) -> Any:
        if not str(params.get("user_id") or "").strip():
            raise NodeOpsError("user_id required", "bad_params")
        engine = str(params.get("engine") or "")
        if engine not in ("claude", "codex"):
            raise NodeOpsError("engine must be claude or codex", "bad_params")
        root = Path(node_ops._operator({"user_id": params["user_id"]}).personal_root)  # noqa: SLF001
        if engine == "claude":
            raw = read_inside(claude_home_dir(root) / ".claude.json", root)
            try:
                doc = json_codec.loads(raw) if raw else {}
            except ValueError:
                doc = {}
            servers = doc.get("mcpServers") if isinstance(doc, dict) else None
        else:
            raw = read_inside(codex_home_dir(root) / "config.toml", root)
            try:
                servers = tomllib.loads(raw).get("mcp_servers") if raw else None
            except tomllib.TOMLDecodeError:
                servers = None
        return {"servers": summaries(servers)}

    return {"team_mcp_list_local": list_local}
