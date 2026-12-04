"""第 3 项控制面：项目 CRUD、权限、进度、资源校验、resource_execution 规则。"""

from __future__ import annotations

from types import SimpleNamespace

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from awb_cp.team.projects import issue_branch, resource_execution
from team_harness import TeamHarness


def setup() -> SimpleNamespace:
    h = TeamHarness()
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    emp = h.store.create_user(username="emp-a", password="x", kind="ai")
    h.store.assign_user(emp["id"], h.default_node["id"])
    with h.ctx.session() as s:
        for sid in ("tsp", "tsp2"):
            s.add(tm.TeamSpace(id=sid, name=sid, slug=sid, issue_prefix="S", settings_json={}, created_by=alice["id"],
                               created_at=iso(), updated_at=iso()))
        s.add(tm.TeamMember(space_id="tsp", user_id=alice["id"], role="owner", created_at=iso()))
        s.add(tm.TeamMember(space_id="tsp", user_id=bob["id"], role="member", created_at=iso()))
        s.add(tm.TeamMember(space_id="tsp2", user_id=carol["id"], role="owner", created_at=iso()))
        s.add(tm.TeamEmployee(model="m", user_id=emp["id"], space_id="tsp", owner_id=alice["id"], name="Eve", engine="codex",
                              starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=iso(), updated_at=iso()))
    return SimpleNamespace(h=h, alice=alice, bob=bob, carol=carol, emp=emp["id"])


def call(x, method, path, user, body=None, status=200):
    r = x.h.client.request(method, f"/team/v1{path}", json=body, headers=user["headers"])
    assert r.status_code == status, r.text
    return r.json().get("result") if status == 200 else r.json()


def events(x, user) -> list[str]:
    return [e["type"] for e in x.h.events_for(user)]


def add_issue(x, number: int, status: str, project_id: str | None) -> None:
    with x.h.ctx.session() as s:
        s.add(tm.TeamIssue(id=f"tis{number}", space_id="tsp", number=number, title="T", status=status,
                           creator_type="member", creator_id=x.alice["id"], properties_json={}, project_id=project_id,
                           last_activity_at=iso(), created_at=iso(), updated_at=iso()))


def test_project_crud_and_events() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.bob, {
        "title": "Launch", "icon": "🚀", "description": "goal", "priority": "high",
        "lead_type": "employee", "lead_id": x.emp, "start_date": "2026-10-01", "due_date": "2026-12-31",
    })
    assert p["status"] == "planned" and p["priority"] == "high" and p["lead_id"] == x.emp
    assert (p["issue_count"], p["done_count"], p["resource_count"]) == (0, 0, 0)
    assert [q["id"] for q in call(x, "GET", "/spaces/tsp/projects", x.alice)] == [p["id"]]

    upd = call(x, "PUT", f"/projects/{p['id']}", x.bob, {"status": "in_progress", "due_date": None, "lead_type": None,
                                                          "lead_id": None})
    assert upd["status"] == "in_progress" and upd["due_date"] is None and upd["lead_id"] is None
    assert upd["title"] == "Launch" and upd["start_date"] == "2026-10-01"
    assert call(x, "GET", f"/projects/{p['id']}", x.alice)["status"] == "in_progress"
    assert call(x, "GET", "/spaces/tsp/projects?status=planned", x.alice) == []
    assert len(call(x, "GET", "/spaces/tsp/projects?q=laun", x.alice)) == 1
    assert events(x, x.alice)[:2] == ["project:created", "project:updated"]


def test_project_archive_hides_it_and_rejects_new_work_until_restored() -> None:
    x = setup()
    project = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "Launch"})
    pid = project["id"]
    call(x, "POST", "/spaces/tsp/issues", x.alice, {"title": "Original", "project_id": pid})
    route = f"/projects/{pid}/archive"
    assert call(x, "PUT", route, x.alice, {"archived": True})["archived_at"]
    assert call(x, "GET", "/spaces/tsp/projects", x.alice) == []
    assert [row["id"] for row in call(x, "GET", "/spaces/tsp/projects?archived=true", x.alice)] == [pid]
    assert call(x, "GET", f"/projects/{pid}", x.alice)["issue_count"] == 1
    call(x, "POST", "/spaces/tsp/issues", x.alice, {"title": "New", "project_id": pid}, status=400)
    assert call(x, "PUT", route, x.alice, {"archived": False})["archived_at"] is None
    assert call(x, "POST", "/spaces/tsp/issues", x.alice, {"title": "New", "project_id": pid})["project_id"] == pid


def test_project_validation() -> None:
    x = setup()
    for body in ({"title": ""}, {"title": "a", "status": "active"}, {"title": "a", "priority": "p0"},
                 {"title": "a", "start_date": "2026/10/01"}, {"title": "a", "lead_type": "member", "lead_id": x.carol["id"]},
                 {"title": "a", "lead_type": "squad", "lead_id": "x"}, {"title": "a", "lead_id": x.emp}):
        assert call(x, "POST", "/spaces/tsp/projects", x.alice, body, status=400)["code"] == "team_invalid", body


def test_outsiders_see_nothing_and_only_admin_deletes() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    call(x, "GET", f"/projects/{p['id']}", x.carol, status=404)
    call(x, "GET", "/spaces/tsp/projects", x.carol, status=404)
    call(x, "PUT", f"/projects/{p['id']}", x.carol, {"title": "hack"}, status=404)
    call(x, "GET", f"/projects/{p['id']}/resources", x.carol, status=404)
    call(x, "DELETE", f"/projects/{p['id']}", x.bob, status=403)

    add_issue(x, 1, "todo", p["id"])
    r = call(x, "POST", f"/projects/{p['id']}/resources", x.alice, {"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.x/a/b.git"}})
    call(x, "DELETE", f"/projects/{p['id']}", x.alice)
    call(x, "GET", f"/projects/{p['id']}", x.alice, status=404)
    with x.h.ctx.session() as s:
        assert s.get(tm.TeamIssue, "tis1").project_id is None
        assert s.get(tm.TeamProjectResource, r["id"]) is None
    assert "project:deleted" in events(x, x.alice)


def test_progress_counts_done_and_cancelled_including_custom_terminal_status() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    with x.h.ctx.session() as s:
        s.add(tm.TeamStatus(id="tst_x", space_id="tsp", key="shipped", name="Shipped", category="done", color="#000",
                            created_at=iso(), updated_at=iso()))
    for n, status in enumerate(("todo", "in_progress", "done", "cancelled", "shipped"), start=1):
        add_issue(x, n, status, p["id"])
    add_issue(x, 9, "done", None)
    got = call(x, "GET", f"/projects/{p['id']}", x.alice)
    assert (got["issue_count"], got["done_count"], got["cancelled_count"]) == (5, 2, 1)
    listed = call(x, "GET", "/spaces/tsp/projects", x.alice)[0]
    assert (listed["issue_count"], listed["done_count"], listed["cancelled_count"]) == (5, 2, 1)


def _blob(x, user, space: str, name: str) -> str:
    r = x.h.client.post(f"/team/v1/spaces/{space}/blobs", content=b"PK\x05\x06" + b"\0" * 18,
                        headers={**user["headers"], "X-Filename": name, "Content-Type": "application/zip"})
    return r.json()["result"]["id"]


#: 项目里的一台 SSH 机器（ADR-0045）：地址、账号、登录方式进 ref，密码单独传、不回
MACHINE = {"host": "192.0.2.50", "user": "deploy", "auth": "password", "dir": "/data/proj/"}


def probes(x) -> list[dict]:
    return [params for _node, method, params in x.h.node_calls if method == "team_ssh_host_test"]


def test_resource_validation() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    path = f"/projects/{p['id']}/resources"
    zip_ok = _blob(x, x.alice, "tsp", "a.zip")
    bad = [
        {"kind": "github_repo", "ref": {"url": "https://x/y.git"}},
        {"kind": "awb", "ref": {"source": "git", "git_url": "not a url"}},
        {"kind": "awb", "ref": {"source": "git", "git_url": "file:///etc/passwd"}},
        {"kind": "awb", "ref": {"source": "git", "git_url": "https://u:secret@gitlab.x/a/b.git"}},
        {"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.x/a/b.git", "ref": "bad..ref"}},
        # 每名员工各一份的目录不再能新加：用共享文件夹
        {"kind": "awb", "ref": {"source": "upload", "blob_id": zip_ok}},
        {"kind": "awb", "ref": {"source": "empty"}},
        {"kind": "awb", "ref": {"source": "local"}},
        {"kind": "ssh", "ref": {**MACHINE, "dir": "relative/dir"}, "secret": "pw"},
        {"kind": "ssh", "ref": {"host": "192.0.2.50", "auth": "password"}, "secret": "pw"},
        {"kind": "ssh", "ref": {**MACHINE, "auth": "token"}, "secret": "pw"},
        {"kind": "ssh", "ref": {**MACHINE, "port": 0}, "secret": "pw"},
        {"kind": "ssh", "ref": {**MACHINE, "host": "a b"}, "secret": "pw"},
        {"kind": "svn", "ref": {"url": "svn://ic-svn/usb/trunk"}},
        {"kind": "svn", "ref": {"host_id": "h1", "url": "ic-svn/usb/trunk"}},
        {"kind": "svn", "ref": {"host_id": "h1", "url": "git://ic-svn/usb"}},
        {"kind": "svn", "ref": {"host_id": "h1", "url": "svn://ic-svn"}},
        {"kind": "svn", "ref": {"host_id": "h1", "url": "https://u:secret@ic-svn/usb/trunk"}},
    ]
    for body in bad:
        assert call(x, "POST", path, x.bob, body, status=400)["code"] == "team_invalid", body

    git = call(x, "POST", path, x.bob, {"kind": "awb", "label": "repo", "ref": {
        "source": "git", "git_url": "git@gitlab.x:team/app.git", "ref": "release/1.0", "default_branch_hint": "main",
        "extra": "dropped"}})
    assert git["ref"] == {"source": "git", "git_url": "git@gitlab.x:team/app.git", "ref": "release/1.0",
                          "default_branch_hint": "main"}
    # SSH 机器的凭证给项目里所有员工用：普通成员填不了；owner 填要带密码，登录一次才存，凭证不回
    machine = {"kind": "ssh", "label": "eda", "ref": MACHINE, "secret": "pw"}
    assert call(x, "POST", path, x.bob, machine, status=403)["code"] == "team_ssh_machine_forbidden"
    assert call(x, "POST", path, x.alice, {**machine, "secret": ""}, status=400)["code"] == "team_invalid"
    x.h.node_handler = lambda node_id, method, params: (_ for _ in ()).throw(RuntimeError("Authentication failed"))
    failed = call(x, "POST", path, x.alice, machine, status=400)
    assert failed["code"] == "team_ssh_login_failed" and "Authentication failed" in failed["error"]
    x.h.node_handler = x.h.default_node_handler
    ssh = call(x, "POST", path, x.alice, machine)
    assert ssh["ref"] == {"host_id": "deploy@192.0.2.50", "host": "192.0.2.50", "port": 22, "user": "deploy",
                          "auth": "password", "dir": "/data/proj"}
    assert ssh["has_secret"] is True and "pw" not in str(ssh)
    assert probes(x)[-1] == {"host": "192.0.2.50", "port": 22, "user": "deploy", "auth": "password", "secret": "pw",
                             "user_id": x.alice["id"]}
    assert "pw" not in str(call(x, "GET", path, x.bob))
    # 同一个账号连同一台机器算一个（kwork_ssh 里按 id 区分），换个常用目录也不行
    call(x, "POST", path, x.alice, {**machine, "ref": {**MACHINE, "dir": "/other"}}, status=409)
    svn = call(x, "POST", path, x.bob, {"kind": "svn", "ref": {"host_id": "h1", "host_label": "etx",
                                                                "url": "svn+ssh://ic-svn/usb_phy/trunk/"}})
    assert svn["ref"] == {"host_id": "h1", "host_label": "etx", "url": "svn+ssh://ic-svn/usb_phy/trunk"}
    call(x, "POST", path, x.bob, {"kind": "svn", "ref": {"host_id": "h1", "url": "svn+ssh://ic-svn/usb_phy/trunk"}},
         status=409)
    assert call(x, "POST", path, x.bob, {"kind": "svn", "ref": {"host_id": "h1", "url": "file:///srv/svn/usb"}})
    assert [r["id"] for r in call(x, "GET", path, x.alice)][:3] == [git["id"], ssh["id"], svn["id"]]
    assert call(x, "GET", f"/projects/{p['id']}", x.alice)["resource_count"] == 4
    for r in call(x, "GET", path, x.alice)[2:]:
        call(x, "DELETE", f"/project-resources/{r['id']}", x.bob)
    # 新建仓库只在添加时；改资源时给 new 是错的
    call(x, "PUT", f"/project-resources/{git['id']}", x.bob, {"ref": {"source": "new"}}, status=400)
    # 共享文件夹不用填任何东西，一个项目只能一个；不能和别的资源互相换（里面的文件会丢）
    shared = call(x, "POST", path, x.bob, {"kind": "awb", "ref": {"source": "shared", "git_url": "dropped"}})
    assert shared["ref"] == {"source": "shared"}
    assert call(x, "POST", path, x.bob, {"kind": "awb", "ref": {"source": "shared"}}, status=409)["code"] == \
        "team_resource_duplicate"
    call(x, "PUT", f"/project-resources/{git['id']}", x.bob, {"ref": {"source": "shared"}}, status=400)
    call(x, "PUT", f"/project-resources/{shared['id']}", x.bob,
         {"ref": {"source": "git", "git_url": "https://gitlab.x/a/c.git"}}, status=400)
    call(x, "DELETE", f"/project-resources/{shared['id']}", x.bob)

    # 只改常用目录不用重填密码、也不再登录；换了机器或账号就得重填
    tried = len(probes(x))
    moved = call(x, "PUT", f"/project-resources/{ssh['id']}", x.alice, {"ref": {**MACHINE, "dir": "/data/other"}, "label": "B"})
    assert moved["ref"]["dir"] == "/data/other" and moved["label"] == "B" and moved["has_secret"] and len(probes(x)) == tried
    call(x, "PUT", f"/project-resources/{ssh['id']}", x.alice, {"ref": {**MACHINE, "user": "ops"}}, status=400)
    call(x, "PUT", f"/project-resources/{ssh['id']}", x.bob, {"ref": {**MACHINE, "dir": "/x"}}, status=403)
    call(x, "PUT", f"/project-resources/{ssh['id']}", x.alice, {"ref": {**MACHINE, "dir": "rel"}}, status=400)
    with x.h.ctx.session() as s:
        assert s.get(tm.TeamProjectResource, ssh["id"]).secret == "pw"
    call(x, "PUT", f"/project-resources/{ssh['id']}", x.carol, {"label": "x"}, status=404)
    call(x, "DELETE", f"/project-resources/{ssh['id']}", x.carol, status=404)
    call(x, "DELETE", f"/project-resources/{ssh['id']}", x.bob)
    assert len(call(x, "GET", path, x.alice)) == 1
    kinds = [e for e in events(x, x.alice) if e.startswith("project_resource:")]
    assert kinds == (["project_resource:created"] * 4 + ["project_resource:deleted"] * 2
                     + ["project_resource:created", "project_resource:deleted", "project_resource:updated",
                        "project_resource:deleted"])


def test_create_project_with_resources_is_atomic() -> None:
    x = setup()
    bad = {"title": "P", "resources": [{"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.x/a/b.git"}},
                                       {"kind": "ssh", "ref": {"host_id": "h", "dir": "x"}}]}
    call(x, "POST", "/spaces/tsp/projects", x.alice, bad, status=400)
    assert call(x, "GET", "/spaces/tsp/projects", x.alice) == []
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P", "resources": [
        {"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.x/a/b.git"}}]})
    assert p["resource_count"] == 1 and p["resources"][0]["position"] == 0


def test_create_project_with_a_machine_that_fails_to_log_in_leaves_nothing_behind() -> None:
    """新建项目时带的 SSH 机器登录失败：项目和排在它前面的资源都不留下（登录在写库之前做）。"""
    x = setup()
    body = {"title": "P", "resources": [{"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.x/a/b.git"}},
                                        {"kind": "ssh", "ref": MACHINE, "secret": "pw"}]}
    x.h.node_handler = lambda node_id, method, params: (_ for _ in ()).throw(RuntimeError("Authentication failed"))
    assert call(x, "POST", "/spaces/tsp/projects", x.alice, body, status=400)["code"] == "team_ssh_login_failed"
    assert call(x, "GET", "/spaces/tsp/projects", x.alice) == []
    with x.h.ctx.session() as s:
        assert s.query(tm.TeamProjectResource).count() == 0
    assert call(x, "POST", "/spaces/tsp/projects", x.bob, body, status=403)["code"] == "team_ssh_machine_forbidden"
    x.h.node_handler = x.h.default_node_handler
    tried = len(probes(x))
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, body)
    assert p["resource_count"] == 2 and len(probes(x)) == tried + 1  # 只登录一次


def test_resource_execution_rules_and_service() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P", "resources": [
        {"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.x/a/b.git"}},
        {"kind": "ssh", "ref": MACHINE, "secret": "pw"},
        {"kind": "svn", "ref": {"host_id": "h", "url": "svn://ic/usb/trunk"}},
    ]})
    svc = x.h.ctx.services["projects"]
    with x.h.ctx.session() as s:
        s.add(tm.TeamProjectResource(id="tpr_shared", project_id=p["id"], space_id="tsp", kind="awb",
                                     ref_json={"source": "shared"}, label="", position=3, created_by=x.alice["id"],
                                     created_at=iso()))
    with x.h.ctx.session() as s:
        git, ssh, svn, empty = svc.project_resources(s, p["id"])
        assert svc.project_view(s, s.get(tm.TeamProject, p["id"]))["resource_count"] == 4
        # 一人一份工作副本：员工之间不互锁，同一员工在同一资源上串行
        v1, v2 = resource_execution(svn, employee_id="u_emp"), resource_execution(svn, employee_id="u_other")
        assert (v1["type"], v1["mode"]) == ("svn", "per_employee") and v1["lock"] == f"svn:u_emp:{svn.id}" != v2["lock"]
        # 工作目录：先 AWB，再 SVN；SSH 机器不当工作目录
        assert svc.primary_resource([ssh, svn, git]) is git and svc.primary_resource([ssh, svn]) is svn
        assert svc.primary_resource([ssh]) is None and svc.primary_resource([]) is None
        g = resource_execution(git, employee_id="u_emp")
        assert (g["type"], g["mode"], g["lock"]) == ("git", "worktree", None)
        # 共享文件夹：不同员工并行，同一员工串行（工位目录是同一个）
        e1, e2 = resource_execution(empty, employee_id="u_emp"), resource_execution(empty, employee_id="u_other")
        assert (e1["type"], e1["mode"]) == ("shared", "parallel") and e1["lock"] == f"shared:u_emp:{empty.id}" != e2["lock"]
        names = {resource_execution(r, employee_id="u")["workspace"] for r in (git, empty, svn)}
        assert len(names) == 3 and all(n.startswith("tp-") and n.replace("-", "").isalnum() for n in names)
        assert resource_execution(git, employee_id="u")["workspace"] == g["workspace"]


def test_issue_branch_uses_employee_number_and_keeps_legacy_branch() -> None:
    x = setup()
    with x.h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).number = 7
    with x.h.ctx.session() as s:
        assert issue_branch(s, x.emp, "ENG-12") == "agent/e7/eng-12"
        assert issue_branch(s, x.emp, "") == "agent/e7/task"
        assert len(issue_branch(s, x.emp, "y" * 80)) == len("agent/e7/") + 30
        # 工号上线前已按登录名推过分支的任务接着用老分支，别的任务不受影响
        s.add(tm.TeamRun(id="run_old", space_id="tsp", employee_id=x.emp, kind="issue", status="completed",
                         branch_name="agent/emp-a/eng-12", context_json={}, issue_snapshot_json={},
                         engine="codex", model="m", created_at=iso()))
        s.flush()
        assert issue_branch(s, x.emp, "ENG-12") == "agent/emp-a/eng-12"
        assert issue_branch(s, x.emp, "ENG-13") == "agent/e7/eng-13"


def test_service_functions_for_tools_use_employee_owner_role() -> None:
    import pytest

    from awb_cp.team.core import TeamForbidden

    x = setup()
    svc = x.h.ctx.services["projects"]
    with x.h.ctx.session() as s:
        row = svc.create_project(s, x.h.ctx, space_id="tsp", actor_type="employee", actor_id=x.emp,
                                 fields={"title": "By AI", "resources": [{"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.x/a/b.git"}}]})
        res = svc.add_resource(s, x.h.ctx, row.id, actor_type="employee", actor_id=x.emp,
                               fields={"kind": "ssh", "ref": MACHINE, "secret": "pw"})
        svc.update_resource(s, x.h.ctx, res.id, actor_type="employee", actor_id=x.emp, fields={"label": "eda"})
        svc.update_project(s, x.h.ctx, row.id, actor_type="employee", actor_id=x.emp, fields={"status": "paused"})
        svc.remove_resource(s, x.h.ctx, res.id, actor_type="employee", actor_id=x.emp)
        project_id = row.id
        assert row.created_by == x.emp and row.status == "paused"
    # 员工的所有者是 alice（owner）→ 能删；换成 bob 当所有者（member）→ 403
    with x.h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).owner_id = x.bob["id"]
    with pytest.raises(TeamForbidden):
        with x.h.ctx.session() as s:
            svc.delete_project(s, x.h.ctx, project_id, actor_type="employee", actor_id=x.emp)
    with x.h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).owner_id = x.alice["id"]
    with x.h.ctx.session() as s:
        svc.delete_project(s, x.h.ctx, project_id, actor_type="employee", actor_id=x.emp)
    evs = x.h.events_for(x.alice)
    proj = [e for e in evs if e["type"].startswith("project")]
    assert {e["actor_type"] for e in proj} == {"employee"}
    assert [e["type"] for e in proj][-1] == "project:deleted"


def test_non_manager_gets_403_not_409_for_a_machine_already_attached() -> None:
    x = setup()
    x.h.node_handler = x.h.default_node_handler
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    path = f"/projects/{p['id']}/resources"
    machine = {"kind": "ssh", "label": "eda", "ref": MACHINE, "secret": "pw"}
    call(x, "POST", path, x.alice, machine)
    other = call(x, "POST", path, x.alice, {"kind": "ssh", "label": "b", "secret": "pw",
                                            "ref": {**MACHINE, "host": "192.0.2.51"}})
    # 普通成员先被挡在权限上：已挂的机器（同一账号连同一台）也是 403，不泄露它已经挂过
    assert call(x, "POST", path, x.bob, {**machine, "ref": {**MACHINE, "dir": "/other"}},
                status=403)["code"] == "team_ssh_machine_forbidden"
    assert call(x, "PUT", f"/project-resources/{other['id']}", x.bob, {"ref": MACHINE},
                status=403)["code"] == "team_ssh_machine_forbidden"


def test_employee_project_lead_cannot_set_up_ssh_machine() -> None:
    import pytest

    from awb_cp.team.core import TeamForbidden

    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P", "lead_type": "employee", "lead_id": x.emp})
    with x.h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).owner_id = x.bob["id"]  # 所有者是普通成员，员工自己是负责人
    svc = x.h.ctx.services["projects"]
    with pytest.raises(TeamForbidden) as err:
        with x.h.ctx.session() as s:
            svc.add_resource(s, x.h.ctx, p["id"], actor_type="employee", actor_id=x.emp,
                             fields={"kind": "ssh", "ref": MACHINE, "secret": "pw"})
    assert err.value.code == "team_ssh_machine_forbidden"


def test_delete_project_publishes_each_issue_and_resource_position_validated() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    add_issue(x, 1, "todo", p["id"])
    path = f"/projects/{p['id']}/resources"
    body = {"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.x/a/b.git"}}
    for bad in ("x", [1], 2**40, -(2**40)):
        call(x, "POST", path, x.alice, {**body, "position": bad}, status=400)
    res = call(x, "POST", path, x.alice, {**body, "position": 3})
    call(x, "PUT", f"/project-resources/{res['id']}", x.alice, {"position": "x"}, status=400)
    call(x, "DELETE", f"/projects/{p['id']}", x.alice)
    with x.h.ctx.session() as s:
        issue = s.get(tm.TeamIssue, "tis1")
        assert issue.project_id is None and int(issue.revision) == 2
    updated = [e for e in x.h.events_for(x.alice) if e["type"] == "issue:updated"]
    assert updated and updated[-1]["payload"]["changes"] == ["project_id"]
    assert updated[-1]["payload"]["issue"]["project_id"] is None


def test_project_activity_only_lists_visible_project_changes() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "One"})
    q = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "Two"})
    issue = call(x, "POST", "/spaces/tsp/issues", x.alice, {"title": "Visible", "project_id": p["id"]})
    call(x, "POST", "/spaces/tsp/issues", x.alice, {"title": "Different project", "project_id": q["id"]})
    call(x, "PATCH", f"/issues/{issue['id']}", x.bob, {"status": "done"})
    call(x, "PATCH", f"/issues/{issue['id']}", x.bob, {"priority": "high"})
    entries = call(x, "GET", f"/projects/{p['id']}/activity", x.bob)["entries"]
    assert [entry["action"] for entry in entries] == ["priority_changed", "status_changed", "created"]
    assert {entry["issue"]["id"] for entry in entries} == {issue["id"]}
    assert {(entry["issue"]["status"], entry["issue"]["status_category"]) for entry in entries} == {("done", "done")}
    transition = entries[1]["details"]
    assert transition["from"] != transition["to"] == "done"
    call(x, "GET", f"/projects/{p['id']}/activity", x.carol, status=404)


def test_project_progress_breakdown_history_and_forecast(monkeypatch) -> None:
    from datetime import datetime, timezone
    from awb_cp.team import project_progress
    from awb_cp.team.statuses import seed_builtin_statuses

    x = setup()
    project = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "Launch"})
    pid = project["id"]
    label = call(x, "POST", "/spaces/tsp/labels", x.alice, {"name": "frontend", "color": "#123456"})
    add_issue(x, 1, "done", pid)
    add_issue(x, 2, "in_progress", pid)
    add_issue(x, 3, "cancelled", pid)
    add_issue(x, 4, "done", None)
    with x.h.ctx.session() as session:
        seed_builtin_statuses(session, "tsp")
        session.get(tm.TeamProject, pid).created_at = "2026-10-01T00:00:00Z"
        for number in range(1, 5):
            session.get(tm.TeamIssue, f"tis{number}").created_at = "2026-10-01T00:00:00Z"
        session.get(tm.TeamIssue, "tis1").archived_at = "2026-11-01T14:00:00Z"
        session.get(tm.TeamIssue, "tis2").assignee_type = "member"
        session.get(tm.TeamIssue, "tis2").assignee_id = x.bob["id"]
        session.add(tm.TeamIssueLabel(issue_id="tis2", label_id=label["id"]))
        session.add(tm.TeamIssueLabel(issue_id="tis3", label_id=label["id"]))
        session.add(tm.TeamActivity(id="progress-change", space_id="tsp", issue_id="tis1",
                                    actor_type="member", actor_id=x.alice["id"], action="status_changed",
                                    details_json={"from": "in_progress", "to": "done"},
                                    created_at="2026-11-01T12:00:00.100000Z"))
    monkeypatch.setattr(project_progress, "now_dt", lambda: datetime(2026, 11, 25, tzinfo=timezone.utc))
    url = f"/projects/{pid}/progress"
    view = call(x, "GET", url, x.alice)
    assert (view["scope"], view["completed"], view["started"], view["cancelled"]) == (2, 1, 1, 1)
    assert view["assignees"] == [{"key": f"member:{x.bob['id']}", "count": 1, "completed": 0},
                                 {"key": "none", "count": 1, "completed": 1}]
    assert {row["key"]: (row["count"], row["completed"]) for row in view["labels"]} == {label["id"]: (1, 0), "none": (1, 1)}
    assert view["history"][0] == {"date": "2026-10-01", "scope": 2, "completed": 0, "started": 2}
    assert view["history"][-1] == {"date": "2026-11-25", "scope": 2, "completed": 1, "started": 1}
    assert view["completion_date"] == "2026-12-23"
    query = f"/spaces/tsp/issues?project={pid}&label=none&archived=include&status_category=unstarted,started,done"
    assert [row["id"] for row in call(x, "GET", query, x.bob)["issues"]] == ["tis1"]
    call(x, "GET", url, x.carol, status=404)
    with x.h.ctx.session() as session:
        session.get(tm.TeamIssue, "tis4").project_id = pid
        session.add(tm.TeamActivity(id="progress-transfer", space_id="tsp", issue_id="tis4",
                                    actor_type="member", actor_id=x.alice["id"], action="project_changed",
                                    details_json={"from": None, "to": pid}, created_at="2026-11-24T12:00:00Z"))
    view = call(x, "GET", url, x.alice)
    assert view["history"][-1]["completed"] == 2
    assert view["completion_date"] == "2026-12-23"  # The transferred, already completed task adds no velocity.
