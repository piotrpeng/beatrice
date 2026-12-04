"""从评论创建子任务（Multica source_context）：预览快照、手动 / 数字员工两种创建、来源变化对比、带上下文重试。"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from awb_cp.team import models as tm
from test_team_quick_create import Env as QuickEnv


class Env(QuickEnv):
    def __init__(self) -> None:
        super().__init__()
        self.issue = self.req("POST", f"/spaces/{self.space}/issues", json={"title": "来源任务", "description": "背景"})

    def req(self, method: str, path: str, user: dict | None = None, **kw):
        r = self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)
        assert r.status_code < 300, r.text
        return r.json()["result"]

    def raw(self, method: str, path: str, user: dict | None = None, **kw):
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def comment(self, content: str, parent_id: str | None = None, user: dict | None = None, **body) -> dict:
        return self.req("POST", f"/issues/{self.issue['id']}/comments", user,
                        json={"content": content, "parent_id": parent_id, **body})

    def preview(self, comment_id: str, user: dict | None = None) -> dict:
        return self.req("GET", f"/comments/{comment_id}/sub-issue-preview", user)

    def manual(self, comment_id: str, token: str, **issue):
        return self.raw("POST", f"/comments/{comment_id}/sub-issues",
                        json={"mode": "manual", "capture_token": token, "issue": {"title": "子任务", **issue}})


def test_preview_captures_thread_up_to_anchor() -> None:
    e = Env()
    root = e.comment("根")
    e.comment("另一条讨论")
    anchor = e.comment("锚点", root["id"], e.bob)
    later = e.comment("之后的回复", root["id"])
    p = e.preview(anchor["id"], e.bob)
    assert [c["content"] for c in p["comment_thread"]] == ["根", "锚点"]
    assert p["anchor_comment_id"] == anchor["id"] and p["source_issue"]["identifier"] == "ACM-1"
    assert p["comment_thread"][1]["author"] == {"type": "member", "id": e.bob["id"], "name": "Bob"}
    assert p["capture_token"].startswith("sha256:") and p["capture_token"].endswith(":" + e.issue["id"])
    assert p["limits"]["comment_count"] == 2
    # 回复之后的评论不影响锚点更早的预览；锚点本身改了 token 就变
    assert e.preview(anchor["id"])["capture_token"] == p["capture_token"]
    assert e.preview(later["id"])["capture_token"] != p["capture_token"]
    # 外人 404；进度更新类评论不能当锚点
    carol = e.h.add_user("carol")
    assert e.raw("GET", f"/comments/{anchor['id']}/sub-issue-preview", carol).status_code == 404
    progress = e.comment("进度", type="progress_update")
    r = e.raw("GET", f"/comments/{progress['id']}/sub-issue-preview")
    assert (r.status_code, r.json()["code"]) == (409, "source_context_invalid_path")


def test_snapshot_marks_embedded_attachments_and_leaves_others_unmarked() -> None:
    """嵌进正文的附件在快照里带 embedded: true（客户端据此不单列），回形针加的不带这个键（旧快照的摘要不变）。"""
    e = Env()

    def upload(name: str) -> dict:
        return e.h.client.post(f"/team/v1/spaces/{e.space}/blobs", content=b"x",
                               headers={**e.alice["headers"], "X-Filename": name, "Content-Type": "text/plain"}
                               ).json()["result"]

    pasted, clip, shot, doc = upload("pasted.png"), upload("clip.txt"), upload("shot.png"), upload("doc.txt")
    e.req("PATCH", f"/issues/{e.issue['id']}", json={"attachment_ids": [clip["id"]], "inline_attachment_ids": [pasted["id"]]})
    anchor = e.comment("带图", attachment_ids=[doc["id"]], inline_attachment_ids=[shot["id"]])
    p = e.preview(anchor["id"])
    issue_files = {a["filename"]: a.get("embedded", "无此键") for a in p["source_issue"]["attachments"]}
    assert issue_files == {"pasted.png": True, "clip.txt": "无此键"}
    comment_files = {a["filename"]: a.get("embedded", "无此键") for a in p["comment_thread"][-1]["attachments"]}
    assert comment_files == {"shot.png": True, "doc.txt": "无此键"}


def test_manual_create_attaches_snapshot_and_reports_changes() -> None:
    e = Env()
    root = e.comment("根")
    anchor = e.comment("锚点", root["id"])
    e.comment("锚点之后的回复", root["id"], e.bob)  # 在锚点之后，不在快照里
    token = e.preview(anchor["id"])["capture_token"]
    r = e.manual(anchor["id"], token, parent_id="ignored", assignee_type="member", assignee_id=e.bob["id"])
    assert r.status_code == 201, r.text
    child = r.json()["result"]
    assert child["parent_id"] == e.issue["id"] and child["assignee_id"] == e.bob["id"]
    sc = e.req("GET", f"/issues/{child['id']}")["source_context"]
    assert (sc["display_state"], sc["anchor_comment_state"], sc["can_open_current_source"]) == ("unchanged", "available", True)
    assert sc["current_source"] == {"issue_id": e.issue["id"], "anchor_comment_id": anchor["id"], "identifier": "ACM-1"}
    assert [c["content"] for c in sc["snapshot"]["comment_thread"]] == ["根", "锚点"]
    assert sc["snapshot"]["captured_by_user_id"] == e.alice["id"] and sc["usage"] == "read_only_historical_background"
    assert "source_context" not in e.req("GET", f"/issues/{e.issue['id']}")  # 只有子任务带

    # 捕获后：改标题、加描述附件、改根评论、删锚点 → 逐项报出来
    blob = e.h.client.post(f"/team/v1/spaces/{e.space}/blobs", content=b"x", headers={
        **e.alice["headers"], "X-Filename": "a.txt", "Content-Type": "text/plain"}).json()["result"]["id"]
    e.req("PATCH", f"/issues/{e.issue['id']}", json={"title": "来源任务（改）", "attachment_ids": [blob]})
    e.req("PATCH", f"/comments/{root['id']}", json={"content": "根（改）"})
    e.req("DELETE", f"/comments/{anchor['id']}")
    sc = e.req("GET", f"/issues/{child['id']}")["source_context"]
    assert sc["display_state"] == "changed" and sc["anchor_comment_state"] == "deleted"
    assert sc["current_source"] is None and not sc["can_open_current_source"]
    assert sc["change_reasons"] == ["issue_title", "issue_description_attachments", "comment_thread"]
    assert sc["change_details"]["changed_comment_ids"] == [root["id"]]
    assert sc["change_details"]["removed_comment_ids"] == [anchor["id"]]
    assert [c["filename"] for c in sc["change_details"]["description_attachment_changes"]] == ["a.txt"]
    # 来源任务删掉（子任务留着、脱离父任务）→ deleted；子任务删掉 → 上下文一起删
    e.req("DELETE", f"/issues/{e.issue['id']}")
    sc = e.req("GET", f"/issues/{child['id']}")["source_context"]
    assert (sc["display_state"], sc["source_issue_state"]) == ("deleted", "deleted")
    e.req("DELETE", f"/issues/{child['id']}")
    with e.h.ctx.session() as s:
        assert not s.query(tm.TeamIssueSourceContext).filter_by(issue_id=child["id"]).count()


def test_new_reply_and_author_rename_in_detail() -> None:
    e = Env()
    root = e.comment("根", user=e.bob)
    token = e.preview(root["id"])["capture_token"]
    child = e.manual(root["id"], token).json()["result"]
    e.comment("捕获后新增", root["id"])  # 在锚点之后：不在边界里，不算变化
    with e.h.ctx.session() as s:
        from awb_cp import models as cm

        s.get(cm.User, e.bob["id"]).display_name = "Bobby"
    sc = e.req("GET", f"/issues/{child['id']}")["source_context"]
    assert sc["display_state"] == "unchanged"
    assert sc["source_author_state"] == [{"type": "member", "id": e.bob["id"], "captured_name": "Bob",
                                          "current_name": "Bobby", "state": "renamed"}]


@pytest.mark.parametrize("mutate", ["edit", "delete", "bad_token"])
def test_stale_preview_is_rejected(mutate: str) -> None:
    e = Env()
    anchor = e.comment("锚点")
    token = e.preview(anchor["id"])["capture_token"]
    if mutate == "edit":
        e.req("PATCH", f"/comments/{anchor['id']}", json={"content": "改了"})
        want = "source_context_changed"
    elif mutate == "delete":
        e.comment("回复", anchor["id"])  # 有回复：删后留墓碑
        e.req("DELETE", f"/comments/{anchor['id']}")
        want = "anchor_comment_deleted"
    else:
        token, want = "nope", "source_context_changed"
    r = e.manual(anchor["id"], token)
    assert (r.status_code, r.json()["code"]) == (409, want), r.text
    with e.h.ctx.session() as s:
        assert s.query(tm.TeamIssue).count() == 1 and not s.query(tm.TeamIssueSourceContext).count()


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_agent_mode_quotes_snapshot_and_attaches_on_create(engine: str) -> None:
    e = Env()
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, e.emp).engine = engine
    anchor = e.comment("锚点：要拆出去的事")
    token = e.preview(anchor["id"])["capture_token"]
    r = e.raw("POST", f"/comments/{anchor['id']}/sub-issues", json={
        "mode": "agent", "capture_token": token, "quick_create": {"employee_id": e.emp, "prompt": "拆成子任务"}})
    assert r.status_code == 202, r.text
    run_id = r.json()["result"]["run_id"]
    with e.h.ctx.session() as s:
        row = s.query(tm.TeamIssueSourceContext).one()
        assert (row.state, row.origin_run_id, row.issue_id) == ("pending", run_id, None)
    payload = e.claim()
    assert "Captured source context" in payload["prompt"] and "锚点：要拆出去的事" in payload["prompt"]
    assert e.issue["id"] in payload["prompt"]  # 父任务固定是来源任务
    made = e.tool(payload["run_token"], "issue_create", {"title": "拆出的子任务", "parent": e.issue["id"]})
    assert made.status_code == 200, made.text
    sc = e.req("GET", f"/issues/{made.json()['result']['id']}")["source_context"]
    assert sc["snapshot"]["anchor_comment_id"] == anchor["id"] and sc["display_state"] == "unchanged"
    # 数字员工读任务时也看得到
    got = e.tool(payload["run_token"], "issue_get", {"issue_id": made.json()["result"]["id"]}).json()["result"]
    assert got["source_context"]["id"] == sc["id"]


def test_agent_mode_too_large_and_retry_after_failure() -> None:
    e = Env()
    big = e.comment("x" * 60_000)
    token = e.preview(big["id"])["capture_token"]
    r = e.raw("POST", f"/comments/{big['id']}/sub-issues", json={
        "mode": "agent", "capture_token": token, "quick_create": {"employee_id": e.emp, "prompt": "y" * 20_000}})
    assert (r.status_code, r.json()["code"]) == (422, "source_context_too_large")
    assert r.json()["data"]["limits"]["text_bytes"] > 60_000

    anchor = e.comment("锚点")
    token = e.preview(anchor["id"])["capture_token"]
    run_id = e.req("POST", f"/comments/{anchor['id']}/sub-issues", json={
        "mode": "agent", "capture_token": token, "quick_create": {"employee_id": e.emp, "prompt": "拆"}})["run_id"]
    e.claim()
    e.node(f"runs/{run_id}/fail", {"failure_reason": "agent_error.unknown", "error": "boom"})
    item = next(i for i in e.inbox() if i["type"] == "quick_create_failed")
    context_id = item["details"]["source_context_id"]
    # 只有发起人能重试
    r = e.raw("POST", f"/runs/{run_id}/retry-source-context", e.bob)
    assert (r.status_code, r.json()["code"]) == (409, "source_context_retry_unavailable")
    retried = e.raw("POST", f"/runs/{run_id}/retry-source-context")
    assert retried.status_code == 202, retried.text
    new_run = retried.json()["result"]["run_id"]
    # 重试已经接管了上下文：对旧运行再点一次不能再起第二个
    again = e.raw("POST", f"/runs/{run_id}/retry-source-context")
    assert again.json()["code"] == "source_context_retry_unavailable"
    payload = e.claim()
    assert payload["run_id"] == new_run and "锚点" in payload["prompt"]
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamIssueSourceContext, context_id).origin_run_id == new_run
    made = e.tool(payload["run_token"], "issue_create", {"title": "子任务"}).json()["result"]
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamIssueSourceContext, context_id)
        assert (row.state, row.issue_id) == ("attached", made["id"])
    # 已挂上任务的不能再重试
    r = e.raw("POST", f"/runs/{run_id}/retry-source-context")
    assert r.json()["code"] == "source_context_retry_unavailable"


def test_retry_after_automatic_retry_also_failed() -> None:
    """快速创建先失败被自动重试，自动重试的那条也失败：对最新那条点重试照样能起；对已被自动重试过的旧运行点 → 不行。"""
    e = Env()
    anchor = e.comment("锚点")
    token = e.preview(anchor["id"])["capture_token"]
    first = e.req("POST", f"/comments/{anchor['id']}/sub-issues", json={
        "mode": "agent", "capture_token": token, "quick_create": {"employee_id": e.emp, "prompt": "拆"}})["run_id"]
    e.claim()
    e.node(f"runs/{first}/fail", {"failure_reason": "timeout", "error": "slow"})  # 可重试：起自动重试
    with e.h.ctx.session() as s:
        auto = s.scalar(select(tm.TeamRun.id).where(tm.TeamRun.retry_of_run_id == first))
        s.get(tm.TeamRun, auto).status, s.get(tm.TeamRun, auto).fire_at = "queued", None
    assert e.claim()["run_id"] == auto
    e.node(f"runs/{auto}/fail", {"failure_reason": "agent_error.unknown", "error": "boom"})
    r = e.raw("POST", f"/runs/{first}/retry-source-context")
    assert r.json()["code"] == "source_context_retry_unavailable"
    retried = e.raw("POST", f"/runs/{auto}/retry-source-context")
    assert retried.status_code == 202, retried.text
