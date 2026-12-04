"""platform_settings 表，以及管理端首页那两个计数查询。"""

from __future__ import annotations

import json
from typing import Any

from sqlalchemy import delete, distinct, func, select, text

from awb_common import json_codec
from awb_common.db import upsert
from awb_common.store.models import (
    OperatorRow,
    PlatformSettingRow,
    SessionRow,
    TurnRow,
    WorkspaceRow,
)
from awb_common.store.types import _days_ago_iso, _now


class PlatformSettingMixin:
    def admin_stats(self) -> dict[str, Any]:
        def count(stmt: Any) -> int:
            return int(s.scalar(stmt) or 0)

        with self._session() as s:
            op_total = count(select(func.count()).select_from(OperatorRow))
            op_active = count(
                select(func.count()).select_from(OperatorRow).where(OperatorRow.active.is_(True))
            )
            ws_total = count(select(func.count()).select_from(WorkspaceRow))
            sess_total = count(select(func.count()).select_from(SessionRow))
            sess_running = count(
                select(func.count()).select_from(SessionRow).where(SessionRow.status == "running")
            )
            # last 24h turns by string compare on ISO local timestamps
            since = _days_ago_iso(1)
            turns_24h = count(
                select(func.count(distinct(func.coalesce(TurnRow.turn_group, TurnRow.id)))).where(
                    TurnRow.created_at >= since
                )
            )
        return {
            "operators_total": op_total,
            "operators_active": op_active,
            "workspaces_total": ws_total,
            "sessions_total": sess_total,
            "sessions_running": sess_running,
            "turns_24h": turns_24h,
        }

    def operator_counts(self) -> list[dict[str, Any]]:
        with self._session() as s:
            rows = (
                s.execute(
                    text(
                        """
                    SELECT o.id, o.name, o.display_name, o.personal_root, o.created_at, o.active,
                      o.unix_user, o.unix_uid, o.unix_gid, o.home_dir,
                      o.lifecycle, o.credential_mode, o.created_unix,
                      (SELECT COUNT(*) FROM workspaces w WHERE w.operator_id = o.id) AS workspaces,
                      (SELECT COUNT(*) FROM sessions s WHERE s.operator_id = o.id) AS sessions
                    FROM operators o
                    ORDER BY o.name
                    """
                    )
                )
                .mappings()
                .all()
            )
        out = []
        for r in rows:
            d = dict(r)
            d["active"] = bool(d["active"])
            d["created_unix"] = bool(d.get("created_unix"))
            d["lifecycle"] = d.get("lifecycle") or "active"
            out.append(d)
        return out

    def get_platform_setting(self, key: str) -> Any | None:
        """Return parsed JSON value for a platform setting, or None if missing."""
        key = str(key or "").strip()
        if not key:
            return None
        with self._session() as s:
            row = s.get(PlatformSettingRow, key)
            raw = row.value_json if row else None
        if raw is None:
            return None
        if isinstance(raw, (dict, list)):
            return raw
        try:
            return json_codec.loads(raw)
        except (TypeError, json.JSONDecodeError):
            return raw

    def set_platform_setting(
        self,
        key: str,
        value: Any,
        *,
        updated_by: str | None = None,
    ) -> None:
        key = str(key or "").strip()
        if not key:
            raise ValueError("setting key required")
        payload = json_codec.dump_text(value)
        with self._session() as s:
            upsert(
                s,
                PlatformSettingRow,
                [
                    {
                        "setting_key": key,
                        "value_json": payload,
                        "updated_at": _now(),
                        "updated_by": updated_by,
                    }
                ],
                ("value_json", "updated_at", "updated_by"),
            )

    def delete_platform_setting(self, key: str) -> bool:
        key = str(key or "").strip()
        if not key:
            return False
        with self._session() as s:
            result = s.execute(
                delete(PlatformSettingRow).where(PlatformSettingRow.setting_key == key)
            )
            return result.rowcount > 0
