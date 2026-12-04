"""Team · 任务与评论：W-14 ~ W-19、W-91、W-610、W-812（多行文本 / 多个链接属性）、W-700（筛选项任务数）。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

from typing import Any
from urllib.parse import urlencode

import pytest

from lab import CP_URL, Node, Resp, http, acc_name
from test_team_spaces import listen, new_space, team


def must(r: Resp) -> Any:
    assert r.ok, f"{r.status} {r.body!r:.300}"
    return r.result


def owner_id(me: Node, sid: str) -> str:
    return next(m["user_id"] for m in must(team("GET", f"/spaces/{sid}/members", me)) if m["role"] == "owner")


def new_issue(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": acc_name("issue"), **body}))


def comment(node: Node, issue_id: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/issues/{issue_id}/comments", node, {"content": "acc-comment", **body}))


def comments(node: Node, issue_id: str) -> dict[str, dict[str, Any]]:
    return {c["id"]: c for c in must(team("GET", f"/issues/{issue_id}/comments", node))}


@pytest.mark.case("W-17")
def test_labels_and_custom_properties(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}))
        issue = new_issue(me, sid)
        label = must(team("POST", f"/spaces/{sid}/labels", other, {"name": "acc-label", "color": "#00ff00"}))
        with listen(me) as tap:
            tagged = must(team("POST", f"/issues/{issue['id']}/labels", other, {"label_id": label["id"]}))
            assert [x["id"] for x in tagged["labels"]] == [label["id"]]
            changed = tap.wait(lambda e: e["type"] == "issue_labels:changed", "issue_labels:changed")
        assert changed[-1]["payload"]["issue_id"] == issue["id"]
        body = {"name": "acc-sev", "type": "select", "config": {"options": [{"name": "S1", "color": "#ff0000"}]}}
        assert team("POST", f"/spaces/{sid}/properties", other, body).status == 403
        prop = must(team("POST", f"/spaces/{sid}/properties", me, body))
        option = prop["config"]["options"][0]["id"]
        bad = team("PATCH", f"/issues/{issue['id']}", other, {"properties": {prop["id"]: "acc-not-an-option"}})
        assert bad.status == 400
        must(team("PATCH", f"/issues/{issue['id']}", other, {"properties": {prop["id"]: option}}))
        assert must(team("GET", f"/issues/{issue['id']}", me))["properties"] == {prop["id"]: option}


@pytest.mark.case("W-18")
def test_comment_threads_resolve_reactions_attachments_tombstone(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        issue = new_issue(me, sid)
        iid = issue["id"]
        root = comment(me, iid, content="acc root")
        reply = comment(me, iid, content="acc reply", parent_id=root["id"])
        nested = comment(me, iid, content="acc nested", parent_id=reply["id"])
        assert {root["thread_root_id"], reply["thread_root_id"], nested["thread_root_id"]} == {root["id"]}
        resolved = must(team("POST", f"/comments/{reply['id']}/resolve", me))
        assert resolved["id"] == root["id"] and resolved["resolved_at"]
        assert resolved["conclusion_comment_id"] == reply["id"]
        comment(me, iid, content="acc reopen", parent_id=nested["id"])
        assert comments(me, iid)[root["id"]]["resolved_at"] is None
        for _ in range(2):
            must(team("POST", f"/comments/{root['id']}/reactions", me, {"emoji": "👍"}))
        assert len(comments(me, iid)[root["id"]]["reactions"]) == 1
        blob = http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=b"acc-attachment", token=me.token,
                    headers={"X-Filename": "acc-file.txt", "Content-Type": "text/plain"})
        blob_id = must(blob)["id"]
        with_file = comment(me, iid, content="acc see file", attachment_ids=[blob_id])
        assert [a["blob_id"] for a in with_file["attachments"]] == [blob_id]
        assert http("GET", f"{CP_URL}/team/v1/blobs/{blob_id}", token=me.token).body == b"acc-attachment"
        # 线程首条有回复 → 墓碑；回复全删掉后墓碑也消失
        must(team("DELETE", f"/comments/{root['id']}", me))
        stone = comments(me, iid)[root["id"]]
        assert stone["deleted_at"] and stone["content"] == ""
        for cid in reversed([c["id"] for c in comments(me, iid).values() if c["thread_root_id"] == root["id"]
                             and c["id"] != root["id"]]):
            must(team("DELETE", f"/comments/{cid}", me))
        assert root["id"] not in comments(me, iid)


@pytest.mark.case("W-91")
def test_timeline_pages_and_keeps_reply_context(me: Node) -> None:
    with new_space(me) as space:
        issue = new_issue(me, space["id"])
        root = comment(me, issue["id"], content="/note acc-root")
        discussion = [comment(me, issue["id"], content=f"/note acc-{i}") for i in range(82)]
        reply = comment(me, issue["id"], content="/note acc-reply", parent_id=root["id"])
        path = f"/issues/{issue['id']}/timeline"
        first = must(team("GET", path, me))
        ids = {entry["id"] for entry in first["entries"]}
        assert root["id"] in ids and reply["id"] in ids
        assert discussion[0]["id"] not in ids and first["next_cursor"]
        assert len(first["entries"]) == 81  # 每页 80 条，另补讨论根

        def chronological(page: dict[str, Any]) -> None:
            keys = [(entry["created_at"], entry["id"]) for entry in page["entries"]]
            assert keys == sorted(keys)

        chronological(first)
        history = must(team("GET", f"{path}?{urlencode({'cursor': first['next_cursor']})}", me))
        chronological(history)
        assert history["next_cursor"] is None
        older_comments = {entry["id"] for entry in history["entries"] if entry["type"] == "comment"}
        assert ids | older_comments == {root["id"], reply["id"], *[entry["id"] for entry in discussion]}
        assert [entry["action"] for entry in history["entries"] if entry["type"] == "activity"] == ["created"]
        thread = must(team("GET", f"{path}/thread/{reply['id']}", me))
        assert {entry["id"] for entry in thread} == {root["id"], reply["id"]}
