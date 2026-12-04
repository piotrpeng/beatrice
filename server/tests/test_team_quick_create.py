"""用数字员工创建（Multica quick-create）：接口校验、排运行、数字员工建任务、收件箱结局。"""

from __future__ import annotations

import uuid

import pytest

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from team_harness import TeamHarness


class Env:
    def __init__(self, engine: str = "claude", access: str = "space") -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob = h.add_user("alice"), h.add_user("bob")
        r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"},
                          headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        self.space = r.json()["result"]["id"]
        with h.ctx.session() as s:
            s.add(tm.TeamMember(space_id=self.space, user_id=self.bob["id"], role="member", created_at=iso()))
        self.emp = self.employee("Eve", engine=engine, access=access)

    def employee(self, name: str, *, engine: str = "claude", access: str = "space") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        self.h.store.assign_user(ai["id"], self.h.default_node["id"])
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(user_id=ai["id"], space_id=self.space, owner_id=self.alice["id"], name=name,
                                  engine=engine, model="m", access=access, access_members_json=[], starters_json=[],
                                  custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def quick(self, body: dict, user: dict | None = None):
        return self.h.client.post(f"/team/v1/spaces/{self.space}/issues/quick-create", json=body,
                                  headers=(user or self.alice)["headers"])

    def claim(self) -> dict:
        r = self.h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [], "wait_sec": 0},
                               headers=self.h.default_node["headers"])
        assert r.status_code == 200, r.text
        cmds = [c for c in r.json()["result"]["commands"] if c["type"] == "run"]
        assert len(cmds) == 1, cmds
        return cmds[0]["run"]

    def node(self, path: str, body: dict) -> dict:
        r = self.h.client.post(f"/team/node/v1/{path}", json=body, headers=self.h.default_node["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def tool(self, token: str, name: str, args: dict):
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                                  headers=self.h.default_node["headers"])

    def inbox(self, user: dict | None = None) -> list[dict]:
        r = self.h.client.get(f"/team/v1/spaces/{self.space}/inbox", headers=(user or self.alice)["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["items"]


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_employee_creates_issue_and_requester_gets_done(engine: str) -> None:
    e = Env(engine)
    r = e.quick({"employee_id": e.emp, "prompt": "修一下收件箱加载慢", "priority": "high"}, e.bob)
    assert r.status_code == 202, r.text
    run_id = r.json()["result"]["run_id"]
    payload = e.claim()
    assert payload["run_id"] == run_id and payload["engine"] == engine
    assert "修一下收件箱加载慢" in payload["prompt"] and "quick-create" in payload["prompt"]
    made = e.tool(payload["run_token"], "issue_create", {"title": "修复收件箱加载慢", "priority": "high",
                                                         "assignee_id": e.emp})
    assert made.status_code == 200, made.text
    issue = made.json()["result"]
    assert issue["requester_id"] == e.bob["id"]
    # 只许建一个
    again = e.tool(payload["run_token"], "issue_create", {"title": "重复"})
    assert again.status_code == 400 and "already created" in again.text
    e.node(f"runs/{run_id}/complete", {"output": f"Created {issue['identifier']}: 修复收件箱加载慢"})
    items = [i for i in e.inbox(e.bob) if i["type"] == "quick_create_done"]
    assert len(items) == 1
    item = items[0]
    assert item["issue_id"] == issue["id"] and item["actor_id"] == e.emp
    assert item["details"]["original_prompt"] == "修一下收件箱加载慢" and item["details"]["run_id"] == run_id
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamIssue, issue["id"])
        assert (row.origin_type, row.origin_id, row.creator_type, row.requester_user_id) == (
            "quick_create", run_id, "employee", e.bob["id"])
        sub = s.get(tm.TeamSubscriber, (issue["id"], e.bob["id"]))
        assert sub is not None and sub.reason == "creator"
    assert not [i for i in e.inbox(e.alice) if i["type"].startswith("quick_create")]


def test_finished_without_issue_writes_failed_with_reason() -> None:
    e = Env()
    run_id = e.quick({"employee_id": e.emp, "prompt": "建个任务"}).json()["result"]["run_id"]
    e.claim()
    e.node(f"runs/{run_id}/complete", {"output": "Error: title is required"})
    items = [i for i in e.inbox() if i["type"] == "quick_create_failed"]
    assert len(items) == 1 and items[0]["issue_id"] is None
    assert items[0]["body"] == "Error: title is required" and items[0]["title"] == "建个任务"
    assert items[0]["details"]["original_prompt"] == "建个任务" and items[0]["severity"] == "action_required"
    # 输入框里的 @ 提及 / 粘贴的图在标题里只留名字，原话原样保留
    raw = "让 [@Eve](mention://employee/e1) 看 ![a.png](attachment://tb_1)"
    run2 = e.quick({"employee_id": e.emp, "prompt": raw}).json()["result"]["run_id"]
    e.claim()
    e.node(f"runs/{run2}/complete", {"output": "Error: no"})
    failed = [i for i in e.inbox() if i["type"] == "quick_create_failed" and i["details"]["run_id"] == run2][0]
    assert failed["title"] == "让 @Eve 看 a.png" and failed["details"]["original_prompt"] == raw


def test_run_failure_notifies_only_after_retries() -> None:
    e = Env()
    run_id = e.quick({"employee_id": e.emp, "prompt": "建个任务"}).json()["result"]["run_id"]
    e.claim()
    e.node(f"runs/{run_id}/fail", {"failure_reason": "timeout", "error": "slow"})  # 可重试：先不通知
    assert not [i for i in e.inbox() if i["type"] == "quick_create_failed"]
    retry = e.claim()
    assert retry["run_id"] != run_id
    e.node(f"runs/{retry['run_id']}/fail", {"failure_reason": "agent_error.unknown", "error": "boom"})
    items = [i for i in e.inbox() if i["type"] == "quick_create_failed"]
    assert len(items) == 1 and items[0]["body"] == "boom"


def test_squad_routes_to_leader_and_project_parent_land_in_prompt() -> None:
    e = Env()
    with e.h.ctx.session() as s:
        s.add(tm.TeamSquad(id="tsq1", space_id=e.space, name="独立团", leader_id=e.emp, creator_id=e.alice["id"],
                           created_at=iso(), updated_at=iso()))
    proj = e.h.client.post(f"/team/v1/spaces/{e.space}/projects", json={"title": "Web"}, headers=e.alice["headers"])
    assert proj.status_code == 200, proj.text
    parent = e.h.client.post(f"/team/v1/spaces/{e.space}/issues", json={"title": "父任务"},
                             headers=e.alice["headers"]).json()["result"]
    r = e.quick({"squad_id": "tsq1", "prompt": "拆个子任务", "project_id": proj.json()["result"]["id"],
                 "parent_issue_id": parent["id"], "due_date": "2026-11-01"})
    assert r.status_code == 202, r.text
    payload = e.claim()
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, r.json()["result"]["run_id"])
        assert run.employee_id == e.emp and run.is_leader and run.squad_id == "tsq1" and run.kind == "quick_create"
    assert parent["id"] in payload["prompt"] and "2026-11-01" in payload["prompt"] and "tsq1" in payload["prompt"]


@pytest.mark.parametrize(("body", "status", "code"), [
    ({"prompt": "x"}, 400, "team_issue_invalid"),
    ({"prompt": " ", "employee_id": "EMP"}, 400, "team_issue_invalid"),
    ({"prompt": "x", "employee_id": "EMP", "priority": "p0"}, 400, "team_issue_invalid"),
    ({"prompt": "x", "employee_id": "EMP", "due_date": "11/01"}, 400, "team_issue_invalid"),
    ({"prompt": "x", "employee_id": "EMP", "squad_id": "s"}, 400, "team_issue_invalid"),
    ({"prompt": "x", "employee_id": "nope"}, 404, "team_employee_not_found"),
    ({"prompt": "x", "squad_id": "nope"}, 404, "team_squad_not_found"),
    ({"prompt": "x", "employee_id": "EMP", "project_id": "nope"}, 400, "team_issue_invalid"),
    ({"prompt": "x", "employee_id": "EMP", "parent_issue_id": "nope"}, 400, "team_issue_invalid"),
    ({"prompt": "x", "employee_id": "EMP", "attachment_ids": ["nope"]}, 400, "team_attachment_not_found"),
])
def test_validation(body: dict, status: int, code: str) -> None:
    e = Env()
    body = {k: (e.emp if v == "EMP" else v) for k, v in body.items()}
    r = e.quick(body)
    assert (r.status_code, r.json()["code"]) == (status, code), r.text
    with e.h.ctx.session() as s:
        assert not s.query(tm.TeamRun).count()


def test_private_employee_and_non_member_rejected() -> None:
    e = Env(access="private")
    r = e.quick({"employee_id": e.emp, "prompt": "x"}, e.bob)
    assert (r.status_code, r.json()["code"]) == (403, "invocation_not_allowed")
    carol = e.h.add_user("carol")
    r = e.quick({"employee_id": e.emp, "prompt": "x"}, carol)
    assert r.status_code == 404  # 非成员看不到这个团队空间


def test_unavailable_employee_returns_422() -> None:
    e = Env()
    orphan = e.employee("Orphan")
    with e.h.ctx.session() as s:
        from awb_cp import models as cm

        s.delete(s.get(cm.UserNodeAssignment, orphan))
    r = e.quick({"employee_id": orphan, "prompt": "x"})
    assert (r.status_code, r.json()["code"]) == (422, "agent_unavailable")
    runs = e.h.ctx.services["runs"]
    runs.node_seen[e.h.default_node["id"]] = -1e9  # 节点很久没来长轮询
    r = e.quick({"employee_id": e.emp, "prompt": "x"})
    assert (r.status_code, r.json()["data"]["reason_code"]) == (422, "runtime_offline")


def test_pasted_images_become_embedded_attachments_of_the_created_issue() -> None:
    """输入框里粘贴的图（inline_attachment_ids）：描述里还留着引用的建出来标「从正文嵌入」，被数字员工删掉引用的退回普通附件。"""
    e = Env()
    blobs = []
    with e.h.ctx.session() as s:
        for i, name in enumerate(("keep.png", "dropped.png", "clip.txt")):
            blobs.append(f"tb_acc{i}")
            s.add(tm.TeamBlob(id=blobs[-1], space_id=e.space, filename=name, content_type="image/png" if i < 2 else "text/plain",
                              size_bytes=1, sha256="", created_by_type="member", created_by_id=e.alice["id"], created_at=iso()))
    keep, dropped, clip = blobs
    r = e.quick({"employee_id": e.emp, "prompt": f"看这张图 ![keep.png](attachment://{keep})",
                 "inline_attachment_ids": [keep, dropped], "attachment_ids": [clip]})
    assert r.status_code == 202, r.text
    payload = e.claim()
    assert "pasted images and files" in payload["prompt"]
    made = e.tool(payload["run_token"], "issue_create", {
        "title": "看图", "description": f"看这张图\n\n![keep.png](attachment://{keep})"})
    assert made.status_code == 200, made.text
    issue_id = made.json()["result"]["id"]
    with e.h.ctx.session() as s:
        rows = {a.blob_id: a.embedded for a in s.query(tm.TeamAttachment).filter_by(issue_id=issue_id)}
    assert rows == {keep: True, dropped: False, clip: False}
    bad = e.quick({"employee_id": e.emp, "prompt": "x", "inline_attachment_ids": ["nope"]})
    assert (bad.status_code, bad.json()["code"]) == (400, "team_attachment_not_found")
