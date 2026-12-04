"""Team · 任务归档（ADR-0026 第 9 条）：W-1099。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_tools import must, team


def titles(me: Node, sid: str, **params: str) -> set[str]:
    query = "&".join(f"{k}={v}" for k, v in params.items())
    return {i["title"] for i in must(team("GET", f"/spaces/{sid}/issues?{query}", me), "列任务")["issues"]}


@pytest.mark.case("W-1099")
def test_archive_finished_issue(cp: Cp, me: Node) -> None:
    slug = acc_name("archive")
    sid = must(team("POST", "/spaces", me, {"name": slug, "slug": slug}), "建团队空间")["id"]
    try:
        def new(status: str) -> dict[str, Any]:
            return must(team("POST", f"/spaces/{sid}/issues", me, {"title": acc_name(status), "status": status}), "建任务")

        open_, done = new("todo"), new("done")
        r = team("PATCH", f"/issues/{open_['id']}", me, {"archived": True})
        assert r.status == 400, f"没结束的任务也能归档: {r.status} {r.body!r:.300}"
        assert must(team("PATCH", f"/issues/{done['id']}", me, {"archived": True}), "归档")["archived_at"]
        assert titles(me, sid) == {open_["title"]}
        assert titles(me, sid, archived="include") == {open_["title"], done["title"]}
        assert titles(me, sid, archived="only") == {done["title"]}
        found = must(team("GET", f"/spaces/{sid}/search?q={done['title']}", me), "按标题搜")["issues"]
        assert found == [], f"按标题还搜得到已归档的: {found!r:.300}"
        found = must(team("GET", f"/spaces/{sid}/search?q={done['identifier']}", me), "按编号搜")["issues"]
        assert [i["id"] for i in found] == [done["id"]]
        entries = must(team("GET", f"/issues/{done['id']}/timeline", me), "读时间线")["entries"]
        assert any(e["type"] == "activity" and e["action"] == "archived" for e in entries)
        assert must(team("PATCH", f"/issues/{done['id']}", me, {"status": "todo"}), "重新打开")["archived_at"] is None
        r = team("PATCH", f"/spaces/{sid}", me, {"settings": {"auto_archive_days": 0}})
        assert r.status == 400, "自动归档天数 0 应被拒"
        got = must(team("PATCH", f"/spaces/{sid}", me, {"settings": {"auto_archive_days": 30}}), "开自动归档")
        assert got["settings"]["auto_archive_days"] == 30
    finally:
        must(team("DELETE", f"/spaces/{sid}", me), "删团队空间")
