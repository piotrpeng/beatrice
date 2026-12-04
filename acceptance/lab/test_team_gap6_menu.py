"""Team · 体验对齐 Multica 第六轮 · 筛选菜单：W-865 ~ W-867（任务按「项目状态」筛选）。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

import pytest

from lab import Node
from test_team_issues import must, new_issue
from test_team_spaces import new_space, team


def new_project(me: Node, sid: str, status: str) -> dict:
    return must(team("POST", f"/spaces/{sid}/projects", me, {"title": f"acc-proj-{status}", "status": status}))


def found(me: Node, sid: str, query: str) -> set[str]:
    return {i["id"] for i in must(team("GET", f"/spaces/{sid}/issues?{query}", me))["issues"]}


@pytest.mark.case("W-865")
def test_issue_list_filters_by_the_status_of_the_project_it_belongs_to(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        doing, paused = new_project(me, sid, "in_progress"), new_project(me, sid, "paused")
        a = new_issue(me, sid, title="acc-a", project_id=doing["id"])
        b = new_issue(me, sid, title="acc-b", project_id=paused["id"])
        loose = new_issue(me, sid, title="acc-loose")
        assert found(me, sid, "project_status=in_progress") == {a["id"]}
        # 多个状态取并集；没有项目的任务不算在任何项目状态里
        assert found(me, sid, "project_status=in_progress,paused") == {a["id"], b["id"]}
        assert loose["id"] not in found(me, sid, "project_status=in_progress,paused,planned,completed,cancelled")
        # 和别的条件一起是「且」
        assert found(me, sid, f"project_status=in_progress,paused&project={paused['id']}") == {b["id"]}


@pytest.mark.case("W-866")
def test_project_status_facets_drop_their_own_dimension(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        doing, paused = new_project(me, sid, "in_progress"), new_project(me, sid, "paused")
        new_issue(me, sid, title="acc-a", project_id=doing["id"], priority="high")
        new_issue(me, sid, title="acc-b", project_id=doing["id"])
        new_issue(me, sid, title="acc-c", project_id=paused["id"])
        new_issue(me, sid, title="acc-loose")

        def facet(query: str = "") -> dict:
            return must(team("GET", f"/spaces/{sid}/issues/facets{query}", me))["facets"]["project_status"]

        assert facet() == {"in_progress": 2, "paused": 1}
        # 已选「已暂停」：这一维不被自己收窄，其它维度（优先级=高）照常 AND
        assert facet("?project_status=paused&priority=high") == {"in_progress": 1}


@pytest.mark.case("W-867")
def test_project_status_filter_follows_the_project_when_its_status_changes(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        project = new_project(me, sid, "planned")
        issue = new_issue(me, sid, title="acc-a", project_id=project["id"])
        assert found(me, sid, "project_status=in_progress") == set()
        must(team("PATCH", f"/projects/{project['id']}", me, {"status": "in_progress"}))
        assert found(me, sid, "project_status=in_progress") == {issue["id"]}
        assert found(me, sid, "project_status=planned") == set()
