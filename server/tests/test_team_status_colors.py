"""内置状态的默认色（状态六色表，ADR-0037）：新空间种新色号；旧库里还是旧默认色的在控制面启动时改过来，用户改过的不动。"""

from __future__ import annotations

from sqlalchemy import text

from awb_cp.control_store import ControlStore
from team_harness import TeamHarness


def _colors(store: ControlStore, space_id: str) -> dict[str, str]:
    with store.engine.connect() as conn:
        rows = conn.execute(text("SELECT `key`, color FROM team_statuses WHERE space_id = :s AND is_system = 1"),
                            {"s": space_id})
        return {k: c for k, c in rows}


def _space(h: TeamHarness) -> str:
    alice = h.add_user("alice")
    r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"}, headers=alice["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]["id"]


PALETTE = {
    "backlog": "#6b7280", "todo": "#6b7280", "in_progress": "#f59e0b", "in_review": "#2aae5b",
    "blocked": "#d91f37", "done": "#3b82f6", "cancelled": "#6b7280",
}


def test_new_space_seeds_six_color_palette() -> None:
    h = TeamHarness()
    assert _colors(h.store, _space(h)) == PALETTE


def test_statuses_api_returns_the_palette_and_system_flag() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"}, headers=alice["headers"]).json()["result"]["id"]
    rows = h.client.get(f"/team/v1/spaces/{sid}/statuses", headers=alice["headers"]).json()["result"]
    assert {s["key"]: s["color"] for s in rows if s["is_system"]} == PALETTE


def test_startup_recolors_only_untouched_old_defaults() -> None:
    h = TeamHarness()
    sid = _space(h)
    with h.store.engine.begin() as conn:
        conn.execute(text("UPDATE team_statuses SET color = '#22c55e' WHERE space_id = :s AND `key` = 'in_review'"), {"s": sid})
        conn.execute(text("UPDATE team_statuses SET color = '#123456' WHERE space_id = :s AND `key` = 'blocked'"), {"s": sid})
    ControlStore(engine=h.store.engine)  # 控制面重启
    colors = _colors(h.store, sid)
    assert colors["in_review"] == "#2aae5b"
    assert colors["blocked"] == "#123456"
    ControlStore(engine=h.store.engine)  # 再启动一次不出错、不再变
    assert _colors(h.store, sid) == colors
