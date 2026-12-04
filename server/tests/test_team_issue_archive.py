"""任务归档（ADR-0026 第 9 条）：只有已结束的能归档，默认列表 / 搜索不出现，重新打开自动取消，空间可设自动归档。"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.issues import auto_archive
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = TeamHarness()
        self.alice = self.h.add_user("alice")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]

    def req(self, method: str, path: str, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=self.alice["headers"], **kw)

    def call(self, method: str, path: str, **kw: Any) -> Any:
        r = self.req(method, path, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def issue(self, title: str, status: str = "todo") -> dict[str, Any]:
        return self.call("POST", f"/spaces/{self.space}/issues", json={"title": title, "status": status})

    def listed(self, **params: str) -> list[str]:
        return [i["title"] for i in self.call("GET", f"/spaces/{self.space}/issues", params=params)["issues"]]


def test_archive_hides_from_lists_and_search_until_reopened() -> None:
    e = Env()
    open_ = e.issue("open one")
    done = e.issue("finished one", "done")
    r = e.req("PATCH", f"/issues/{open_['id']}", json={"archived": True})
    assert r.status_code == 400 and "finished" in r.text  # 没结束的不能归档
    got = e.call("PATCH", f"/issues/{done['id']}", json={"archived": True})
    assert got["archived_at"]
    assert e.listed() == ["open one"]
    assert sorted(e.listed(archived="include")) == ["finished one", "open one"]
    assert e.listed(archived="only") == ["finished one"]
    assert e.req("GET", f"/spaces/{e.space}/issues", params={"archived": "bogus"}).status_code == 400
    # 搜索：按标题搜不到，按编号直接搜得到；命令面板目录里没有
    assert e.call("GET", f"/spaces/{e.space}/search", params={"q": "finished"})["issues"] == []
    hit = e.call("GET", f"/spaces/{e.space}/search", params={"q": done["identifier"]})["issues"]
    assert [i["id"] for i in hit] == [done["id"]]
    catalog = e.call("GET", f"/spaces/{e.space}/search/catalog")["issues"]
    assert done["id"] not in [i["id"] for i in catalog]
    # 重新打开 → 自动取消归档；动态里有归档和取消
    reopened = e.call("PATCH", f"/issues/{done['id']}", json={"status": "todo"})
    assert reopened["archived_at"] is None
    with e.h.ctx.session() as s:
        actions = [a.action for a in s.scalars(select(tm.TeamActivity).where(
            tm.TeamActivity.issue_id == done["id"]).order_by(tm.TeamActivity.created_at))]
    assert "archived" in actions and "unarchived" in actions
    # 手动取消归档
    e.call("PATCH", f"/issues/{done['id']}", json={"status": "cancelled"})
    e.call("PATCH", f"/issues/{done['id']}", json={"archived": True})
    assert e.call("PATCH", f"/issues/{done['id']}", json={"archived": False})["archived_at"] is None


def test_auto_archive_after_days_setting() -> None:
    e = Env()
    old = e.issue("old done", "done")
    fresh = e.issue("fresh done", "done")
    e.issue("still open")
    with e.h.ctx.session() as s:
        s.get(tm.TeamIssue, old["id"]).updated_at = "2026-01-01T00:00:00Z"
    assert auto_archive(e.h.ctx) == 0  # 没开
    bad = e.req("PATCH", f"/spaces/{e.space}", json={"settings": {"auto_archive_days": 0}})
    assert bad.status_code == 400
    e.call("PATCH", f"/spaces/{e.space}", json={"settings": {"auto_archive_days": 30}})
    assert auto_archive(e.h.ctx) == 1
    assert e.listed(archived="only") == ["old done"]
    assert fresh["id"]
    e.call("PATCH", f"/spaces/{e.space}", json={"settings": {"auto_archive_days": None}})
    with e.h.ctx.session() as s:
        assert "auto_archive_days" not in (s.get(tm.TeamSpace, e.space).settings_json or {})
