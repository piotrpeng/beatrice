"""ADR-0028：管理者打开数字员工的工位（文件 + 终端，含 SSH 项目）。"""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException

from awb_common.auth import authenticate
from awb_common.node_tokens import NodeTokenError, NodeTokenSigner
from awb_common.store.types import Operator
from awb_cp.team import models as tm
from awb_cp.team.core import iso
from team_harness import TeamHarness


# ---------------------------------------------------------------- 票


def _signer() -> NodeTokenSigner:
    return NodeTokenSigner(Ed25519PrivateKey.generate())


def _workspace_token(signer: NodeTokenSigner, **kw: Any) -> str:
    token, _ = signer.issue_workspace_token(**{"user_id": "emp", "actor_id": "alice", "node_id": "n1",
                                               "ttl_seconds": 300, "assignment_revision": 1,
                                               "session_epoch": 1, **kw})
    return token


def test_workspace_ticket_is_not_a_node_access_ticket() -> None:
    signer = _signer()
    token = _workspace_token(signer)
    assert signer.verifier.verify_workspace_token(token, node_id="n1")["actor"] == "alice"
    # 换票 / 登出按 node-access 验：拿工位票换不出一张完整的员工票
    with pytest.raises(NodeTokenError):
        signer.verifier.verify_user_token(token)
    with pytest.raises(NodeTokenError):
        signer.verifier.verify_access_token(token, node_id="n1")
    with pytest.raises(NodeTokenError):
        signer.verifier.verify_workspace_token(token, node_id="n2")
    access, _ = signer.issue_access_token(user_id="emp", node_id="n1", ttl_seconds=300)
    with pytest.raises(NodeTokenError):
        signer.verifier.verify_workspace_token(access, node_id="n1")


class _Store:
    def __init__(self) -> None:
        self.op = Operator(id="emp", name="emp", display_name="emp", personal_root="/x", created_at="")

    def get_operator(self, user_id: str) -> Operator | None:
        return self.op if user_id == "emp" else None

    def get_operator_by_name(self, name: str) -> Operator | None:
        return None


def _auth(signer: NodeTokenSigner, token: str, *, allow_workspace: bool, epoch: int = 1):
    return authenticate(_Store(), "", f"Bearer {token}", allow_admin=False, allow_workspace=allow_workspace,
                        node_id="n1", node_token_verifier=signer.verifier,
                        projection_revision=lambda _u: 1, projection_epoch=lambda _u: epoch)


def test_node_only_accepts_workspace_ticket_where_allowed_and_names_the_actor() -> None:
    signer = _signer()
    token = _workspace_token(signer)
    with pytest.raises(HTTPException) as denied:
        _auth(signer, token, allow_workspace=False)
    assert denied.value.status_code == 401
    ctx = _auth(signer, token, allow_workspace=True)
    assert ctx.operator.id == "emp" and ctx.actor_id == "alice"
    access, _ = signer.issue_access_token(user_id="emp", node_id="n1", ttl_seconds=300)
    assert _auth(signer, access, allow_workspace=True).actor_id == ""
    # 员工的票被整体作废（停用 / 迁移）时工位票一起失效
    with pytest.raises(HTTPException):
        _auth(signer, token, allow_workspace=True, epoch=2)


def test_rpc_whitelist_only_covers_files() -> None:
    from awb_node.app import WORKSPACE_TICKET_RPC_METHODS

    assert {"fs_read", "fs_write", "ssh_fs_list", "ssh_fs_write"} <= WORKSPACE_TICKET_RPC_METHODS
    for method in ("personal_stat", "workspace_exec", "workspace_delete", "ssh_host_add", "ssh_host_list",
                   "session_create", "skill_write"):
        assert method not in WORKSPACE_TICKET_RPC_METHODS


# ---------------------------------------------------------------- 控制面端点


def _space(h: TeamHarness, owner: dict) -> str:
    r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]["id"]


def _member(h: TeamHarness, owner: dict, space: str, user: dict, role: str = "member") -> None:
    r = h.client.post(f"/team/v1/spaces/{space}/members", json={"user_id": user["id"], "role": role},
                      headers=owner["headers"])
    assert r.status_code == 200, r.text


def _employee(h: TeamHarness, owner: dict, space: str, **body: Any) -> str:
    r = h.client.post(f"/team/v1/spaces/{space}/employees",
                      json={"name": "Reviewer", "engine": "claude", "model": "m1", **body}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]["id"]


ROOT = "/data/operators/emp/workspaces"


#: 节点上的工作目录（SSH 项目那一行的名字由 _ssh_project 补进来）
LISTED: list[dict[str, Any]] = []
#: 员工 ~/.ssh 里登记的主机
HOSTS: list[dict[str, Any]] = []


def _harness() -> TeamHarness:
    LISTED[:] = [
        {"name": "team-acme-1", "path": f"{ROOT}/team-acme-1", "exists": True},
        {"name": "team-acme-9", "path": f"{ROOT}/team-acme-9", "exists": False},
        {"name": "default", "path": f"{ROOT}/default", "exists": True},
    ]
    HOSTS[:] = [{"id": "lab-02", "host": "10.0.0.2", "user": "deploy", "auth": "key", "projects": []}]

    def node(node_id: str, method: str, params: dict) -> Any:
        if method == "user_workspace_list":
            return {"workspaces": LISTED}
        if method == "team_ssh_host_list":
            return {"hosts": HOSTS}
        return TeamHarness.default_node_handler(node_id, method, params)

    return TeamHarness(node_handler=node)


def _ssh_project(h: TeamHarness, space: str, owner: dict, *, title: str = "板卡验证", host: str = "lab-02",
                 directory: str = "/srv/board", scratch: bool = True) -> str:
    """建一个挂 SSH 资源的项目；``scratch`` 时节点上已有它的 Server 侧临时目录（员工在上面跑过）。"""
    from awb_cp.team.projects import resource_workspace

    with h.ctx.session() as s:
        project = tm.TeamProject(id=f"tproj_{uuid.uuid4().hex[:12]}", space_id=space, title=title,
                                 created_by=owner["id"], created_at=iso(), updated_at=iso())
        resource = tm.TeamProjectResource(id=f"tres_{uuid.uuid4().hex[:12]}", project_id=project.id, space_id=space,
                                          kind="ssh", ref_json={"host_id": host, "dir": directory},
                                          created_by=owner["id"], created_at=iso())
        s.add_all([project, resource])
        name = resource_workspace(resource)
    if scratch:
        LISTED.append({"name": name, "path": f"{ROOT}/{name}", "exists": True})
    return name


def _run(h: TeamHarness, space: str, employee: str, *, work_dir: str, status: str = "completed",
         issue_id: str | None = None) -> str:
    run_id = f"trun_{uuid.uuid4().hex}"
    with h.ctx.session() as s:
        s.add(tm.TeamRun(id=run_id, space_id=space, employee_id=employee, kind="issue", issue_id=issue_id,
                         status=status, trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         work_dir=work_dir, created_at=iso()))
    return run_id


def test_manager_gets_ticket_and_readable_workspace_list() -> None:
    h = _harness()
    alice = h.add_user("alice")
    space = _space(h, alice)
    emp = _employee(h, alice, space)
    ssh_ws = _ssh_project(h, space, alice)
    issue = h.client.post(f"/team/v1/spaces/{space}/issues", json={"title": "修登录"}, headers=alice["headers"])
    assert issue.status_code == 200, issue.text
    issue_id = issue.json()["result"]["id"]
    run = _run(h, space, emp, work_dir=f"{ROOT}/team-acme-1/src", status="running", issue_id=issue_id)
    _run(h, space, emp, work_dir=f"{ROOT}/{ssh_ws}")

    r = h.client.post(f"/team/v1/employees/{emp}/workspace-access", json={"run_id": run}, headers=alice["headers"])
    assert r.status_code == 200, r.text
    body = r.json()["result"]
    assert body["node"]["url"] == "http://node-default.test"
    claims = h.signer.verifier.verify_workspace_token(body["token"], node_id=body["node"]["id"])
    assert claims["sub"] == emp and claims["actor"] == alice["id"]
    names = [w["name"] for w in body["workspaces"]]
    # 目录已被回收的不列，空的 default 不列；运行中的在前
    assert names == ["team-acme-1", ssh_ws]
    first, ssh = body["workspaces"]
    assert (first["kind"], first["title"], first["identifier"], first["running"]) == ("issue", "修登录", "ACME-1", True)
    assert first["cleanup_at"] is None
    assert ssh["kind"] == "project" and ssh["title"] == "板卡验证" and ssh["scratch"] is True
    assert ssh["ssh"] == {"host": "lab-02", "dir": "/srv/board"}
    assert body["ssh_hosts"] == [{"id": "lab-02", "user": "deploy", "host": "10.0.0.2"}]
    assert body["focus"] == {"workspace": "team-acme-1", "path": "src"}


def test_management_workspace_excludes_private_chat_locations() -> None:
    h = _harness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    space = _space(h, alice)
    _member(h, alice, space, bob, "admin")
    employee = _employee(h, alice, space)
    private = "team-chat-private"
    legacy = "tp-legacy"
    for name in (private, legacy):
        LISTED.append({"name": name, "path": f"{ROOT}/{name}", "exists": True})
    run_id = _run(h, space, employee, work_dir=f"{ROOT}/{legacy}/worktrees/agent/chat")
    with h.ctx.session() as session:
        run = session.get(tm.TeamRun, run_id)
        run.chat_id = "deleted-chat"
        run.kind = "chat"

    access_url = f"/team/v1/employees/{employee}/workspace-access"
    for viewer in (alice, bob):
        response = h.client.post(access_url, json={"run_id": run_id}, headers=viewer["headers"])
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        assert {item["name"] for item in result["workspaces"]} == {"team-acme-1"}
        assert result["focus"] is None
    check = f"/team/node/v1/employees/{employee}/workspace-permission"
    result = h.client.post(check, headers=h.default_node["headers"], json={"actor_id": bob["id"]}).json()["result"]
    assert result == {"allowed": True, "blocked_workspaces": [legacy], "ssh_denied": False}


def test_ssh_projects_are_listed_before_any_run_when_the_host_is_registered() -> None:
    h = _harness()
    alice = h.add_user("alice")
    space = _space(h, alice)
    emp = _employee(h, alice, space)
    fresh = _ssh_project(h, space, alice, title="支付服务", directory="/srv/pay", scratch=False)
    _ssh_project(h, space, alice, title="别的机器", host="not-mine", directory="/srv/x", scratch=False)

    body = h.client.post(f"/team/v1/employees/{emp}/workspace-access", json={},
                         headers=alice["headers"]).json()["result"]
    by_name = {w["name"]: w for w in body["workspaces"]}
    # 员工没登记的主机连不上，不列；登记了的不用先跑任务
    assert set(by_name) == {"team-acme-1", fresh}
    assert by_name[fresh]["kind"] == "project" and by_name[fresh]["title"] == "支付服务"
    assert by_name[fresh]["ssh"] == {"host": "lab-02", "dir": "/srv/pay"}
    assert by_name[fresh]["scratch"] is False


def test_closed_tasks_show_when_their_directory_will_be_cleaned_up() -> None:
    h = _harness()
    alice = h.add_user("alice")
    space = _space(h, alice)
    emp = _employee(h, alice, space)
    issue = h.client.post(f"/team/v1/spaces/{space}/issues", json={"title": "修登录"}, headers=alice["headers"])
    issue_id = issue.json()["result"]["id"]
    _run(h, space, emp, work_dir=f"{ROOT}/team-acme-1", issue_id=issue_id)

    def entry() -> dict[str, Any]:
        body = h.client.post(f"/team/v1/employees/{emp}/workspace-access", json={},
                             headers=alice["headers"]).json()["result"]
        return next(w for w in body["workspaces"] if w["name"] == "team-acme-1")

    assert entry()["cleanup_at"] is None
    with h.ctx.session() as s:
        row = s.get(tm.TeamIssue, issue_id)
        row.status, row.updated_at = "done", "2026-10-29T08:00:00Z"
    assert entry()["cleanup_at"] == "2026-10-30T08:00:00Z"


def test_only_managers_can_open_and_each_open_is_recorded_once_an_hour() -> None:
    h = _harness()
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    space = _space(h, alice)
    _member(h, alice, space, bob)
    _member(h, alice, space, carol, role="admin")
    emp = _employee(h, alice, space, access="space")

    denied = h.client.post(f"/team/v1/employees/{emp}/workspace-access", json={}, headers=bob["headers"])
    assert denied.status_code == 403, denied.text
    assert denied.json()["code"] == "team_employee_manage_forbidden"
    assert not [c for c in h.node_calls if c[1] == "user_workspace_list"]

    for user in (alice, alice, carol):
        r = h.client.post(f"/team/v1/employees/{emp}/workspace-access", json={}, headers=user["headers"])
        assert r.status_code == 200, r.text
    history = h.client.get(f"/team/v1/employees/{emp}/revisions", headers=alice["headers"]).json()["result"]
    opens = [(rev["actor_id"], rev["action"]) for rev in history["revisions"] if rev["action"] == "workspace_open"]
    assert sorted(opens) == sorted([(alice["id"], "workspace_open"), (carol["id"], "workspace_open")])


def test_run_id_must_be_a_string() -> None:
    h = _harness()
    alice = h.add_user("alice")
    space = _space(h, alice)
    emp = _employee(h, alice, space)
    r = h.client.post(f"/team/v1/employees/{emp}/workspace-access", json={"run_id": 3}, headers=alice["headers"])
    assert r.status_code == 400, r.text


def _event(h: TeamHarness, emp: str, user: dict, **body: Any):
    return h.client.post(f"/team/v1/employees/{emp}/workspace-events", json=body, headers=user["headers"])


def test_entering_a_directory_or_opening_a_terminal_is_recorded_with_where() -> None:
    h = _harness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    space = _space(h, alice)
    _member(h, alice, space, bob)
    emp = _employee(h, alice, space, access="space")

    ssh = {"host": "lab-02", "dir": "/srv/pay"}
    for body in ({"action": "dir", "workspace": "team-acme-1", "title": "ACME-1 修登录"},
                 {"action": "dir", "workspace": "team-acme-1", "title": "改了名也算同一个目录"},
                 {"action": "dir", "ssh": ssh, "title": "支付服务"},
                 {"action": "terminal", "ssh": ssh, "title": "支付服务"},
                 {"action": "terminal", "ssh": ssh, "title": "支付服务"}):
        r = _event(h, emp, alice, **body)
        assert r.status_code == 200, r.text
    revs = h.client.get(f"/team/v1/employees/{emp}/revisions", headers=alice["headers"]).json()["result"]["revisions"]
    got = sorted((r["action"], r["new"].get("workspace") or f"{r['new']['host']}:{r['new']['dir']}")
                 for r in revs if r["action"] in ("workspace_dir", "workspace_terminal"))
    # 同一个人在同一个目录做同一种操作，一小时内只记一条
    assert got == [("workspace_dir", "lab-02:/srv/pay"), ("workspace_dir", "team-acme-1"),
                   ("workspace_terminal", "lab-02:/srv/pay")]
    assert all(r["actor_id"] == alice["id"] for r in revs if r["action"].startswith("workspace_"))

    assert _event(h, emp, bob, action="dir", workspace="team-acme-1").status_code == 403
    for bad in ({"action": "write", "workspace": "x"}, {"action": "dir"}, {"action": "dir", "workspace": "../x"},
                {"action": "dir", "ssh": {"host": "lab-02", "dir": "relative"}},
                {"action": "dir", "workspace": "x", "ssh": ssh}):
        assert _event(h, emp, alice, **bad).status_code == 400, bad


def test_svn_project_lists_the_employees_own_copy_once_it_has_run_there() -> None:
    """SVN 项目：员工那份工作副本在远程机上它自己的 home 下，跑过一次、报上来路径后才列，进去看的是远程那份。"""
    from awb_cp.team.projects import resource_workspace

    h = _harness()
    alice = h.add_user("alice")
    space = _space(h, alice)
    emp = _employee(h, alice, space)
    with h.ctx.session() as s:
        project = tm.TeamProject(id="tproj_svn", space_id=space, title="USB PHY", created_by=alice["id"],
                                 created_at=iso(), updated_at=iso())
        resource = tm.TeamProjectResource(id="tres_svn", project_id=project.id, space_id=space, kind="svn",
                                          ref_json={"host_id": "lab-02", "url": "svn://ic/usb/trunk"},
                                          created_by=alice["id"], created_at=iso())
        s.add_all([project, resource])
        name = resource_workspace(resource)

    def listed() -> dict[str, Any]:
        body = h.client.post(f"/team/v1/employees/{emp}/workspace-access", json={},
                             headers=alice["headers"]).json()["result"]
        return {w["name"]: w for w in body["workspaces"]}

    assert name not in listed()
    run = _run(h, space, emp, work_dir=f"{ROOT}/{name}")
    with h.ctx.session() as s:
        row = s.get(tm.TeamRun, run)
        row.lock_key, row.completed_at = f"svn:{emp}:tres_svn", iso()
        row.context_json = {"svn": {"url": "svn://ic/usb/trunk", "path": "/home/deploy/kwork/wc"}}
    got = listed()[name]
    assert got["kind"] == "project" and got["title"] == "USB PHY" and got["scratch"] is False
    assert got["ssh"] == {"host": "lab-02", "dir": "/home/deploy/kwork/wc"}
