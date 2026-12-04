"""Team · 任务重复、产物与搜索：W-78 ~ W-79、W-1010。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

import pytest

from lab import CP_URL, Node, http
from test_team_issues import comment, must, new_issue
from test_team_spaces import new_space, team


def actions(node: Node, issue_id: str) -> list[str]:
    entries = must(team("GET", f"/issues/{issue_id}/timeline", node))["entries"]
    return [e["action"] for e in entries if e["type"] == "activity"]


@pytest.mark.case("W-78")
def test_duplicates(me: Node) -> None:
    with new_space(me) as space:
        sid, prefix = space["id"], space["issue_prefix"]
        a, b, c = (new_issue(me, sid, title=f"acc-{n}") for n in "abc")
        marked = must(team("PATCH", f"/issues/{c['id']}", me, {"duplicate_of_issue_id": a["id"]}))
        assert marked["status"] == "cancelled"
        assert marked["duplicate_of"]["identifier"] == f"{prefix}-1"
        assert [d["id"] for d in must(team("GET", f"/issues/{a['id']}/duplicates", me))["duplicates"]] == [c["id"]]
        assert "duplicate_marked" in actions(me, c["id"]) and "duplicate_added" in actions(me, a["id"])
        assert team("PATCH", f"/issues/{b['id']}", me, {"duplicate_of_issue_id": c["id"]}).status == 409
        reopened = must(team("PATCH", f"/issues/{c['id']}", me, {"status": "todo"}))
        assert reopened["duplicate_of"] is None
        assert must(team("GET", f"/issues/{a['id']}/duplicates", me))["duplicates"] == []
        assert "duplicate_unmarked" in actions(me, c["id"])


@pytest.mark.case("W-79")
def test_search_me_and_deliverables(me: Node, tmp_account) -> None:
    other = tmp_account().login()
    with new_space(me) as space:
        sid = space["id"]
        who = must(team("GET", "/me", me))
        assert who["id"] and who["username"]
        assert must(team("GET", "/me", other))["id"] != who["id"]

        done = new_issue(me, sid, title="acc-findme old", status="done")
        live = new_issue(me, sid, title="acc-findme new")
        gone = new_issue(me, sid, title="acc-findme gone", status="cancelled")
        talked = new_issue(me, sid, title="acc-other")
        comment(me, talked["id"], content="the acc-findme page throws 500")
        must(team("POST", f"/spaces/{sid}/projects", me, {"title": "acc-findme project"}))
        got = must(team("GET", f"/spaces/{sid}/search?q=acc-findme", me))
        assert set(got) == {"issues", "projects"}
        assert [i["id"] for i in got["issues"]] == [live["id"], done["id"], talked["id"], gone["id"]]
        assert "acc-findme page" in got["issues"][2]["matched_comment_snippet"]
        assert [p["title"] for p in got["projects"]] == ["acc-findme project"]
        assert team("GET", f"/spaces/{sid}/search?q=acc-findme", other).status == 404

        def upload(data: bytes) -> str:
            r = http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=data, token=me.token,
                     headers={"X-Filename": "acc-report.md", "Content-Type": "text/markdown"})
            return must(r)["id"]

        v1, v2 = upload(b"v1"), upload(b"v2")
        comment(me, live["id"], content="acc v1", attachment_ids=[v1])
        comment(me, live["id"], content="acc v2", attachment_ids=[v2])
        got = must(team("GET", f"/issues/{live['id']}/deliverables", me))
        assert set(got) == {"files"}
        files = got["files"]
        assert len(files) == 1 and files[0]["latest"]["blob_id"] == v2
        assert [v["blob_id"] for v in files[0]["versions"]] == [v1, v2]


@pytest.mark.case("W-1010")
def test_search_catalog(me: Node, tmp_account) -> None:
    other = tmp_account().login()
    with new_space(me) as space, new_space(me) as elsewhere:
        sid = space["id"]
        first = new_issue(me, sid, title="acc-catalog first")
        second = new_issue(me, sid, title="acc-catalog second", status="cancelled")
        must(team("PATCH", f"/issues/{first['id']}", me, {"title": "acc-catalog renamed"}))
        new_issue(me, elsewhere["id"], title="acc-catalog elsewhere")

        got = must(team("GET", f"/spaces/{sid}/search/catalog", me))["issues"]
        assert [(i["id"], i["title"]) for i in got] == [(first["id"], "acc-catalog renamed"), (second["id"], "acc-catalog second")]
        assert got[0]["identifier"] == first["identifier"] and got[1]["status_category"] == "closed"
        assert set(got[0]) == {"id", "identifier", "number", "title", "status_category", "assignee_type", "assignee_id"}
        assert team("GET", f"/spaces/{sid}/search/catalog", other).status == 404
