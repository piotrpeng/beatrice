"""第 31 项：团队模板（发布 / 模板库 / 撤回权限、快照不含凭据、预览撞名、安装、安装权限）。"""

from __future__ import annotations

import json
import uuid
from typing import Any

import pytest
from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_id, new_token, sha256_hex
from team_harness import TeamHarness

SECRETS = ("glpat-ENV-SECRET", "mcp-SECRET-value", "whsec-SECRET-0123456789", "oauth2-RES-SECRET")


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol, self.dave = (h.add_user(n) for n in ("alice", "bob", "carol", "dave"))
        self.src = self.req("POST", "/spaces", json={"name": "Src", "slug": "src", "issue_prefix": "SRC"})["id"]
        self.dst = self.req("POST", "/spaces", json={"name": "Dst", "slug": "dst", "issue_prefix": "DST"})["id"]
        self.req("POST", f"/spaces/{self.src}/members", json={"user_id": self.bob["id"], "role": "member"})
        self.req("POST", f"/spaces/{self.dst}/members", json={"user_id": self.bob["id"], "role": "member"})
        self.req("POST", f"/spaces/{self.dst}/members", json={"user_id": self.carol["id"], "role": "admin"})

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.call(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def build(self) -> dict[str, str]:
        """来源空间里一整套：skill、两名数字员工（带密钥环境变量和 MCP）、小队、工作流、项目关联的自动化。"""
        sid = self.src
        skill = self.req("POST", f"/spaces/{sid}/skills", json={
            "name": "review", "description": "Review code", "content": "# Review\nbe strict",
            "files": [{"path": "notes/check.md", "content": "checklist"}]})["id"]
        lead = self.req("POST", f"/spaces/{sid}/employees", json={
            "name": "Lead", "engine": "claude", "model": "claude-x", "effort": "high", "instructions": "Lead it",
            "access": "members", "access_members": [self.bob["id"]], "skill_ids": [skill],
            "custom_env": {"GITLAB_TOKEN": SECRETS[0]},
            "mcp_config": {"srv": {"command": "x", "env": {"API_KEY": SECRETS[1]}}}})["id"]
        dev = self.req("POST", f"/spaces/{sid}/employees", json={"name": "Dev", "engine": "claude",
                                                                 "model": "m1", "access": "space"})["id"]
        squad = self.req("POST", f"/spaces/{sid}/squads", json={"name": "Core", "leader_id": lead})["id"]
        self.req("POST", f"/squads/{squad}/members", json={"member_type": "employee", "member_id": dev,
                                                           "role": "builder"})
        self.req("POST", f"/squads/{squad}/members", json={"member_type": "member", "member_id": self.bob["id"]})
        wf = self.req("POST", f"/spaces/{sid}/workflows", json={"name": "Ship", "steps": [
            {"status_key": "in_progress", "handler": {"type": "employee", "id": dev}, "instructions": "build"},
            {"new_status": {"name": "QA", "category": "started"}, "handler": {"type": "member", "id": self.bob["id"]}},
        ]})
        project = self.req("POST", f"/spaces/{sid}/projects", json={"title": "Site", "description": "the site",
                                                                    "lead_type": "employee", "lead_id": lead})["id"]
        self.req("POST", f"/projects/{project}/workflow", json={"workflow_id": wf["id"]})
        with self.h.ctx.session() as s:
            s.add(tm.TeamProjectResource(id=new_id("tpr"), project_id=project, space_id=sid, kind="awb",
                                         ref_json={"source": "git", "git_url": f"https://{SECRETS[3]}@git/x.git"},
                                         label="repo", created_by=self.alice["id"], created_at=iso()))
        ap = self.req("POST", f"/spaces/{sid}/autopilots", json={
            "title": "Nightly", "description": "runbook", "execution_mode": "create_issue",
            "assignee_type": "squad", "assignee_id": squad, "project_id": project, "subscriber_ids": [self.bob["id"]],
            "triggers": [{"kind": "schedule", "cron_expression": "0 9 * * 1", "timezone": "UTC"},
                         {"kind": "webhook", "signing_secret": SECRETS[2]}]})["id"]
        return {"skill": skill, "lead": lead, "dev": dev, "squad": squad, "project": project,
                "autopilot": ap, "workflow": wf["id"]}

    def items(self, tpl_id: str, user: dict | None = None, *, space: str | None = None, engine: str = "claude",
              model: str = "m1", effort: str = "", **over: Any) -> dict[str, Any]:
        """按预览给的建议名全部新建，``over`` 按 key 覆盖。"""
        pv = self.req("POST", f"/templates/{tpl_id}/preview", user, json={"space_id": space or self.dst})
        out: dict[str, Any] = {}
        for it in pv["items"]:
            item: dict[str, Any] = {"action": "create", "name": it["new_name"]}
            if it["kind"] == "employee":
                item.update(engine=engine, model=model, effort=effort)
            if it.get("bindings"):
                item["bindings"] = {b["key"]: None for b in it["bindings"]}
            out[it["key"]] = over.get(it["key"], item)
        return out

    def token(self, employee_id: str, space_id: str) -> str:
        run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=space_id, employee_id=employee_id, kind="issue", status="running",
                             trigger_source="assign", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                             context_json={}, issue_snapshot_json={}, engine="claude",
                             originator_user_id=self.carol["id"], created_at=iso()))
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=employee_id,
                                  space_id=space_id, expires_at=iso_after(3600), created_at=iso()))
        return token

    def tool(self, token: str, name: str, args: dict) -> Any:
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                                  headers=self.h.default_node["headers"])

    def publish(self, ids: dict[str, str], user: dict | None = None, **extra: Any) -> Any:
        body = {"name": "Starter team", "description": "all of it", "skill_ids": [ids["skill"]],
                "employee_ids": [ids["lead"], ids["dev"]], "squad_ids": [ids["squad"]],
                "workflow_ids": [ids["workflow"]], "autopilot_ids": [ids["autopilot"]],
                **extra}
        return self.call("POST", f"/spaces/{self.src}/templates", user, json=body)


@pytest.fixture
def env() -> Any:
    e = Env()
    yield e
    e.h.close()


def test_publish_list_withdraw_permissions(env: Env) -> None:
    ids = env.build()
    assert env.publish(ids, env.bob).status_code == 403  # 来源空间的普通成员
    assert env.publish(ids, env.dave).status_code == 404  # 团队空间外
    tpl = env.publish(ids).json()["result"]
    assert tpl["summary"] == {"skills": 1, "employees": 2, "squads": 1, "workflows": 1, "autopilots": 1,
                              "quick_actions": 0, "labels": 0, "skill_labels": 0, "views": 0}
    types = [e["type"] for e in env.h.delivered if e["space_id"] == env.src]
    assert "template:published" in types
    # 任何登录的真人都看得见（dave 不在任何团队空间）
    assert [t["id"] for t in env.req("GET", "/templates", env.dave)] == [tpl["id"]]
    assert env.req("GET", f"/templates/{tpl['id']}", env.dave)["content"]["employees"]
    assert env.call("POST", f"/templates/{tpl['id']}/withdraw", user=env.dave).status_code == 403
    assert env.call("POST", f"/templates/{tpl['id']}/withdraw", user=env.bob).status_code == 403
    assert env.req("POST", f"/templates/{tpl['id']}/withdraw")["status"] == "withdrawn"
    assert env.req("GET", "/templates", env.dave) == []
    assert env.call("GET", f"/templates/{tpl['id']}", user=env.dave).status_code == 404
    assert [t["id"] for t in env.req("GET", "/templates?mine=1")] == [tpl["id"]]
    assert env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol,
                    json={"space_id": env.dst, "items": {}}).status_code == 404


def test_snapshot_never_carries_credentials(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    with env.h.ctx.session() as s:
        raw = json.dumps(s.get(tm.TeamTemplate, tpl["id"]).content_json)
    for secret in (*SECRETS, "--token", env.bob["id"], "mcp", "access_members", "webhook", "signing", "resources"):
        assert secret not in raw, secret
    lead = tpl["content"]["employees"][0]
    assert lead["env_keys"] == ["GITLAB_TOKEN"] and lead["access"] == "members"
    assert [t["cron_expression"] for t in tpl["content"]["autopilots"][0]["triggers"]] == ["0 9 * * 1"]
    # 真人小队成员不进；工作流的真人处理人由安装者选择
    assert [m["role"] for m in tpl["content"]["squads"][0]["members"]] == ["builder"]
    qa = [st for st in tpl["content"]["workflows"][0]["steps"] if st.get("status")]
    assert qa[0]["status"]["name"] == "QA" and qa[0]["handler"]["type"] == "member"


def test_publish_and_version_follow_current_project_access(env: Env) -> None:
    ids = env.build()
    env.req("POST", f"/spaces/{env.src}/members", json={"user_id": env.carol["id"], "role": "admin"})
    tpl = env.publish(ids, env.carol).json()["result"]
    env.req("PATCH", f"/projects/{ids['project']}", json={"visibility": "private", "title": "Internal project"})
    env.req("PATCH", f"/autopilots/{ids['autopilot']}", json={"description": "Internal runbook"})

    response = env.publish(ids, env.carol)
    assert (response.status_code, response.json()["code"]) == (400, "template_invalid")
    assert "Internal project" not in response.text and "Internal runbook" not in response.text
    body = {"name": "New version", "autopilot_ids": [ids["autopilot"]], "squad_ids": [ids["squad"]],
            "skill_ids": [ids["skill"]], "employee_ids": [ids["lead"], ids["dev"]]}
    denied = env.call("POST", f"/templates/{tpl['id']}/versions", env.carol, json=body)
    assert (denied.status_code, denied.json()["code"]) == (400, "template_invalid")
    original = env.req("GET", f"/templates/{tpl['id']}", env.dave)
    assert (original["version"], original["name"]) == (1, "Starter team")
    assert "projects" not in original["content"] and "goals" not in original["content"]
    assert original["content"]["autopilots"][0]["description"] == "runbook"
    updated = env.req("POST", f"/templates/{tpl['id']}/versions", json=body)
    assert updated["content"]["autopilots"][0]["description"] == "Internal runbook"


def test_incomplete_references(env: Env) -> None:
    ids = env.build()
    r = env.publish(ids, employee_ids=[ids["lead"]])  # 小队成员 Dev 没选
    assert (r.status_code, r.json()["code"]) == (400, "template_incomplete")
    assert [(m["kind"], m["name"], m["required_by"]["kind"]) for m in r.json()["data"]["missing"]] == [
        ("employee", "Dev", "squad"), ("employee", "Dev", "workflow")]
    r = env.call("POST", f"/spaces/{env.src}/templates", json={"name": "Nightly", "autopilot_ids": [ids["autopilot"]]})
    assert r.json()["code"] == "template_incomplete" and r.json()["data"]["missing"][0]["kind"] == "squad"
    # BEAT-20：员工挂的 Skill 没选 → 报 template_incomplete（不静默丢掉），选上才能发布
    r = env.call("POST", f"/spaces/{env.src}/templates", json={"name": "solo", "employee_ids": [ids["lead"]]})
    assert (r.status_code, r.json()["code"]) == (400, "template_incomplete")
    assert [(m["kind"], m["name"], m["required_by"]["kind"]) for m in r.json()["data"]["missing"]] == [
        ("skill", "review", "employee")]
    tpl = env.req("POST", f"/spaces/{env.src}/templates", json={"name": "solo", "employee_ids": [ids["lead"]],
                                                                 "skill_ids": [ids["skill"]]})
    assert len(tpl["content"]["employees"][0]["skill_keys"]) == 1


def test_publish_refuses_lost_avatar(env: Env, object_store) -> None:
    """员工头像对象在对象存储里丢了：不让发布，免得空头像永久进了模板；传回头像后能发布。"""
    from awb_cp import avatar_store

    ids = env.build()
    png = "data:image/png;base64,iVBORw0KGgo="
    env.req("PATCH", f"/employees/{ids['lead']}", json={"avatar": png})
    key = next(k for k in object_store.objects if k.startswith("avatars/"))
    del object_store.objects[key]
    avatar_store._load.cache_clear()
    r = env.call("POST", f"/spaces/{env.src}/templates", json={"name": "solo", "employee_ids": [ids["lead"]]})
    assert (r.status_code, r.json()["code"], r.json()["data"]["names"]) == (400, "template_avatar_lost", ["Lead"])
    env.req("PATCH", f"/employees/{ids['lead']}", json={"avatar": png})
    tpl = env.req("POST", f"/spaces/{env.src}/templates", json={"name": "solo", "employee_ids": [ids["lead"]],
                                                                 "skill_ids": [ids["skill"]]})
    assert tpl["content"]["employees"][0]["avatar"] == png


def test_preview_suggests_names_on_conflict(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    env.req("POST", f"/spaces/{env.dst}/employees", json={"name": "Lead", "engine": "claude", "model": "m1"})
    env.req("POST", f"/spaces/{env.dst}/skills", json={"name": "review"})
    assert env.call("POST", f"/templates/{tpl['id']}/preview", user=env.dave,
                    json={"space_id": env.dst}).status_code == 404
    items = {i["key"]: i for i in env.req("POST", f"/templates/{tpl['id']}/preview", env.bob,
                                          json={"space_id": env.dst})["items"]}
    assert (items["e1"]["conflict"], items["e1"]["new_name"]) == (True, "Lead (2)")
    assert (items["s1"]["conflict"], items["s1"]["new_name"]) == (True, "review (2)")
    assert (items["e2"]["conflict"], items["e2"]["new_name"]) == (False, "Dev")
    assert {i["kind"] for i in items.values()} == {"skill", "employee", "squad", "workflow", "autopilot"}
    # 删掉的员工把名字让出来
    with env.h.ctx.session() as s:
        for emp in s.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == env.dst)):
            emp.deleted_at = iso()
    items = {i["key"]: i for i in env.req("POST", f"/templates/{tpl['id']}/preview", env.bob,
                                          json={"space_id": env.dst})["items"]}
    assert (items["e1"]["conflict"], items["e1"]["new_name"]) == (False, "Lead")


def test_install_creates_everything_owned_by_installer(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    items = env.items(tpl["id"], env.carol, engine="codex", model="gpt-x", effort="low")
    items["q1"]["name"] = "Core team"
    [member_slot] = items["w1"]["bindings"]
    items["w1"]["bindings"][member_slot] = env.carol["id"]
    body = {"space_id": env.dst, "items": items}
    assert env.call("POST", f"/templates/{tpl['id']}/install", user=env.bob, json=body).status_code == 403
    assert env.call("POST", f"/templates/{tpl['id']}/install", user=env.dave, json=body).status_code == 404
    bad = env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol,
                   json={**body, "items": {**items, "e1": {**items["e1"], "engine": "gpt"}}})
    assert bad.status_code == 400
    no_model = {**items, "e1": {k: v for k, v in items["e1"].items() if k != "model"}}
    assert env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol,
                    json={**body, "items": no_model}).status_code == 400
    out = env.req("POST", f"/templates/{tpl['id']}/install", env.carol, json=body)
    made = {kind: {c["key"]: c["id"] for c in rows} for kind, rows in out["created"].items()}
    lead_id, dev_id = made["employees"]["e1"], made["employees"]["e2"]
    lead = env.req("GET", f"/employees/{lead_id}", env.carol)
    assert (lead["owner_id"], lead["engine"], lead["model"], lead["effort"]) == (env.carol["id"], "codex", "gpt-x", "low")
    assert lead["access_members"] == [] and lead["mcp_config"] == {} and "custom_args" not in lead
    assert [sk["id"] for sk in lead["skills"]] == [made["skills"]["s1"]]
    assert env.req("GET", f"/employees/{lead_id}/env", env.carol)["env"] == {"GITLAB_TOKEN": ""}
    skill = env.req("GET", f"/skills/{made['skills']['s1']}", env.carol)
    assert skill["content"].startswith("# Review") and skill["space_id"] == env.dst
    squad = env.req("GET", f"/squads/{made['squads']['q1']}", env.carol)
    assert (squad["name"], squad["leader_id"]) == ("Core team", lead_id)
    members = env.req("GET", f"/squads/{made['squads']['q1']}/members", env.carol)
    assert [(m["member_id"], m["role"]) for m in members] == [(lead_id, "leader"), (dev_id, "builder")]
    flow = env.req("GET", f"/workflows/{made['workflows']['w1']}", env.carol)
    assert any(st["handler"] == {"type": "member", "id": env.carol["id"]} for st in flow["steps"])
    assert flow["space_id"] == env.dst and any(st["handler"].get("id") == dev_id for st in flow["steps"])
    ap = env.req("GET", f"/autopilots/{made['autopilots']['a1']}", env.carol)
    assert (ap["status"], ap["assignee_id"], ap["project_id"]) == ("paused", made["squads"]["q1"], None)
    assert [t["kind"] for t in ap["triggers"]] == ["schedule"] and ap["subscribers"] == []
    with env.h.ctx.session() as s:
        assert not s.scalars(select(tm.TeamGoal).where(tm.TeamGoal.space_id == env.dst)).all()
        assert not s.scalars(select(tm.TeamProject).where(tm.TeamProject.space_id == env.dst)).all()
        assert s.get(tm.TeamTemplate, tpl["id"]).install_count == 1
        record = s.scalars(select(tm.TeamTemplateInstall)).one()
        assert (record.installed_by, record.template_version, record.created_json["employees"]["e1"]) == (
            env.carol["id"], 1, lead_id)
        assert record.created_json["workflows"]["w1"] == flow["id"]
    types = {e["type"] for e in env.h.delivered if e["space_id"] == env.dst}
    assert {"employee:created", "skill:created", "squad:created", "workflow:changed", "autopilot:created"} <= types
    # 新 AI 用户推给了归属节点
    assert {u["id"] for _n, u in env.h.pushed} >= {lead_id, dev_id}
    # 改名撞了 → 409，整笔回滚
    r = env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol,
                 json={**body, "items": {**items, "e1": {**items["e1"], "name": "Dev"}}})
    assert (r.status_code, r.json()["code"]) == (409, "template_name_taken")
    with env.h.ctx.session() as s:
        assert s.get(tm.TeamTemplate, tpl["id"]).install_count == 1


def test_preview_lists_existing_needs_and_employee_runtime(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    skill = env.req("POST", f"/spaces/{env.dst}/skills", json={"name": "review"})["id"]
    pv = env.req("POST", f"/templates/{tpl['id']}/preview", env.bob, json={"space_id": env.dst})
    items = {i["key"]: i for i in pv["items"]}
    assert pv["version"] == 1
    assert items["s1"]["existing_id"] == skill and items["e2"]["existing_id"] is None
    assert (items["e1"]["engine"], items["e1"]["env_keys"]) == ("claude", ["GITLAB_TOKEN"])
    assert items["e1"]["needs"] == ["s1"] and set(items["q1"]["needs"]) == {"e1", "e2"}
    assert items["a1"]["needs"] == ["q1"] and "e2" in items["w1"]["needs"]
    assert [o["id"] for o in pv["existing"]["skill"]] == [skill] and pv["existing"]["employee"] == []
    detail = env.req("GET", f"/templates/{tpl['id']}", env.dave)
    assert set(detail["needs"]["q1"]) == {"e1", "e2"} and detail["source_ids"]["employee_ids"] == [ids["lead"], ids["dev"]]


def test_preview_and_install_only_offer_accessible_target_projects(env: Env) -> None:
    tpl = env.publish(env.build()).json()["result"]
    project = env.req("POST", f"/spaces/{env.dst}/projects",
                      json={"title": "Site", "visibility": "private"})
    helper = env.req("POST", f"/spaces/{env.dst}/employees",
                     json={"name": "Helper", "engine": "claude", "model": "m1",
                           "access": "members", "access_members": [env.carol["id"]]})
    env.req("POST", f"/spaces/{env.dst}/autopilots", json={
        "title": "Nightly", "execution_mode": "create_issue", "project_id": project["id"],
        "assignee_type": "employee", "assignee_id": helper["id"],
    })
    url = f"/templates/{tpl['id']}/preview"
    owner = env.req("POST", url, json={"space_id": env.dst})
    admin = env.req("POST", url, env.carol, json={"space_id": env.dst})
    employee = env.tool(env.token(helper["id"], env.dst), "template_preview",
                        {"template_id": tpl["id"]}).json()["result"]
    assert owner["existing"]["project"] == [{"id": project["id"], "name": "Site"}]
    assert next(i["new_name"] for i in owner["items"] if i["key"] == "a1") == "Nightly (2)"
    for restricted in (admin, employee):
        assert next(i["new_name"] for i in restricted["items"] if i["key"] == "a1") == "Nightly"
        assert project["id"] not in json.dumps(restricted)
    items = env.items(tpl["id"], env.carol)
    items["a1"]["bindings"] = {"project": project["id"]}
    response = env.call("POST", f"/templates/{tpl['id']}/install", env.carol,
                        json={"space_id": env.dst, "items": items})
    assert (response.status_code, response.json()["code"]) == (400, "template_invalid")
    assert env.req("GET", f"/spaces/{env.dst}/template-installs", env.carol) == []


def test_install_items_are_validated(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    other = env.req("POST", f"/spaces/{env.src}/skills", json={"name": "elsewhere"})["id"]
    items = env.items(tpl["id"], env.carol)

    def code(**over: Any) -> tuple[int, str]:
        r = env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol,
                     json={"space_id": env.dst, "items": {**items, **over}})
        return r.status_code, r.json()["code"]

    missing = {k: v for k, v in items.items() if k != "w1"}
    r = env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol, json={"space_id": env.dst, "items": missing})
    assert (r.status_code, r.json()["code"]) == (400, "template_invalid")
    assert code(x9={"action": "skip"}) == (400, "template_invalid")
    assert code(a1={"action": "use", "id": ids["autopilot"]}) == (400, "template_invalid")
    assert code(s1={"action": "use", "id": other}) == (400, "template_invalid")  # 别的空间的
    assert code(s1={"action": "skip", "name": "x"}) == (400, "template_invalid")
    assert code(w1={"action": "create", "name": "P", "model": "m1"}) == (400, "template_invalid")
    assert code(e1={**items["e1"], "env": {"OTHER": "v"}}) == (400, "template_invalid")
    assert code(e2={**items["e2"], "model": "gpt-x"}) == (400, "team_employee_model_invalid")
    r = env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol,
                 json={"space_id": env.dst, "items": {**items, "e1": {"action": "skip"}}})
    assert (r.status_code, r.json()["code"], r.json()["data"]) == (
        400, "template_dependency_skipped", {"key": "q1", "needs": ["e1"]})
    for skipped, dependent in [("s1", "e1"), ("e2", "q1")]:
        overrides = {skipped: {"action": "skip"}, "w1": {"action": "skip"}}
        response = env.call("POST", f"/templates/{tpl['id']}/install", env.carol,
                            json={"space_id": env.dst, "items": {**items, **overrides}})
        assert (response.status_code, response.json()["code"], response.json()["data"]) == (
            400, "template_dependency_skipped", {"key": dependent, "needs": [skipped]})
    assert code(**{k: {"action": "skip"} for k in items}) == (400, "template_nothing_to_install")
    with env.h.ctx.session() as s:
        assert s.scalars(select(tm.TeamTemplateInstall)).all() == []
        assert not s.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == env.dst)).all()


def test_selective_install_maps_onto_existing_and_skips(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    skill = env.req("POST", f"/spaces/{env.dst}/skills", json={"name": "review"})["id"]
    mine = env.req("POST", f"/spaces/{env.dst}/employees", json={"name": "Mine", "engine": "claude", "model": "m1"})
    items = env.items(tpl["id"], env.carol, **{
        "s1": {"action": "use", "id": skill},
        "e1": {"action": "create", "name": "Lead", "engine": "claude", "model": "m1", "effort": "high",
               "env": {"GITLAB_TOKEN": "glpat-new"}},
        "e2": {"action": "use", "id": mine["id"]},
        "w1": {"action": "skip"}})
    items["e1"]["engine"] = "claude"
    out = env.req("POST", f"/templates/{tpl['id']}/install", env.carol, json={"space_id": env.dst, "items": items})
    made = {kind: {c["key"]: c["id"] for c in rows} for kind, rows in out["created"].items()}
    assert made["skills"] == {} and made["workflows"] == {}
    lead_id = made["employees"]["e1"]
    assert list(made["employees"]) == ["e1"]
    lead = env.req("GET", f"/employees/{lead_id}", env.carol)
    assert [sk["id"] for sk in lead["skills"]] == [skill] and lead["effort"] == "high"
    assert env.req("GET", f"/employees/{lead_id}/env", env.carol)["env"] == {"GITLAB_TOKEN": "glpat-new"}
    members = env.req("GET", f"/squads/{made['squads']['q1']}/members", env.carol)
    assert [(m["member_id"], m["role"]) for m in members] == [(lead_id, "leader"), (mine["id"], "builder")]
    ap = env.req("GET", f"/autopilots/{made['autopilots']['a1']}", env.carol)
    assert ap["project_id"] is None and ap["status"] == "paused"
    with env.h.ctx.session() as s:
        assert len(s.scalars(select(tm.TeamSkill).where(tm.TeamSkill.space_id == env.dst)).all()) == 1
        assert s.scalars(select(tm.TeamWorkflow).where(tm.TeamWorkflow.space_id == env.dst,
                                                       tm.TeamWorkflow.is_default.is_(False))).all() == []
        assert s.scalars(select(tm.TeamTemplateInstall)).one().created_json["workflows"] == {}
    assert {"template:installed"} <= {e["type"] for e in env.h.delivered if e["space_id"] == env.dst}


def test_undo_removes_unused_and_keeps_used(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    out = env.req("POST", f"/templates/{tpl['id']}/install", env.carol,
                  json={"space_id": env.dst, "items": env.items(tpl["id"], env.carol)})
    made = {kind: {c["key"]: c["id"] for c in rows} for kind, rows in out["created"].items()}
    # 装好的工作流被项目采用，撤销应保留工作流及其处理人。
    project = env.req("POST", f"/spaces/{env.dst}/projects", json={"title": "Uses Ship"})
    env.req("POST", f"/projects/{project['id']}/workflow", json={"workflow_id": made["workflows"]["w1"]})
    [rec] = env.req("GET", f"/spaces/{env.dst}/template-installs", env.bob)
    assert (rec["template_name"], rec["status"], rec["template_version"], rec["latest_version"]) == (
        "Starter team", "installed", 1, 1)
    assert all(i["present"] for i in rec["items"]) and len(rec["items"]) == 6
    assert env.call("POST", f"/template-installs/{rec['id']}/undo", user=env.bob).status_code == 403
    res = env.req("POST", f"/template-installs/{rec['id']}/undo", env.carol)
    assert {(k["kind"], k["id"], k["reason"]) for k in res["kept"]} == {
        ("workflow", made["workflows"]["w1"], "in_use"), ("employee", made["employees"]["e2"], "in_use")}
    assert {(r["kind"], r["id"]) for r in res["removed"]} == {
        ("autopilot", made["autopilots"]["a1"]), ("squad", made["squads"]["q1"]),
        ("employee", made["employees"]["e1"]), ("skill", made["skills"]["s1"])}
    assert res["status"] == "undone"
    present = {i["key"]: i["present"] for i in res["items"]}
    assert present["w1"] and not present["a1"] and not present["q1"]
    with env.h.ctx.session() as s:
        assert s.get(tm.TeamSkill, made["skills"]["s1"]) is None
        assert s.get(tm.TeamAutopilot, made["autopilots"]["a1"]).status == "archived"
        assert s.get(tm.TeamProject, project["id"]).workflow_id == made["workflows"]["w1"]
    r = env.call("POST", f"/template-installs/{rec['id']}/undo", user=env.carol)
    assert (r.status_code, r.json()["code"]) == (409, "template_install_undone")
    # 名字让出来了：再装一次不撞名
    items = {i["key"]: i for i in env.req("POST", f"/templates/{tpl['id']}/preview", env.carol,
                                          json={"space_id": env.dst})["items"]}
    assert (items["e1"]["conflict"], items["w1"]["conflict"]) == (False, True)


def test_undo_keeps_active_squad_members_with_their_skills_and_labels(env: Env) -> None:
    ids = env.build()
    label = env.req("POST", f"/spaces/{env.src}/labels", json={
        "name": "Review", "color": "#125678", "resource_type": "skill"})
    env.req("POST", f"/skills/{ids['skill']}/labels", json={"label_id": label["id"]})
    tpl = env.publish(ids, skill_label_ids=[label["id"]], workflow_ids=[], autopilot_ids=[]).json()["result"]
    install = env.req("POST", f"/templates/{tpl['id']}/install",
                      json={"space_id": env.dst, "items": env.items(tpl["id"])})
    created = install["created"]
    squad = created["squads"][0]["id"]
    env.req("POST", f"/spaces/{env.dst}/autopilots", json={
        "title": "Uses the new squad", "description": "Review", "assignee_type": "squad",
        "assignee_id": squad, "execution_mode": "create_issue"})
    undo = env.req("POST", f"/template-installs/{install['install_id']}/undo")
    assert undo["removed"] == []
    assert {i["id"] for i in undo["kept"]} == {i["id"] for entries in created.values() for i in entries}
    assert {m["member_id"] for m in env.req("GET", f"/squads/{squad}/members")} == {
        e["id"] for e in created["employees"]}
    skill = created["skills"][0]["id"]
    assert [item["id"] for item in env.req("GET", f"/skills/{skill}/labels")] == [created["skill_labels"][0]["id"]]


def test_undo_keeps_employee_with_runs(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids, employee_ids=[ids["dev"]], skill_ids=[], squad_ids=[], workflow_ids=[],
                      autopilot_ids=[]).json()["result"]
    out = env.req("POST", f"/templates/{tpl['id']}/install", env.carol,
                  json={"space_id": env.dst, "items": env.items(tpl["id"], env.carol)})
    dev = out["created"]["employees"][0]["id"]
    env.token(dev, env.dst)  # 跑过一次
    res = env.req("POST", f"/template-installs/{out['install_id']}/undo", env.carol)
    assert (res["removed"], [(k["id"], k["reason"]) for k in res["kept"]]) == ([], [(dev, "has_runs")])


def test_install_history_and_undo_follow_current_project_access(env: Env) -> None:
    tpl = env.publish(env.build()).json()["result"]
    out = env.req("POST", f"/templates/{tpl['id']}/install",
                  json={"space_id": env.dst, "items": env.items(tpl["id"])})
    # 上一代安装记录包含项目。历史项仍按当前权限展示，撤销也不可越权处理。
    project_id = env.req("POST", f"/spaces/{env.dst}/projects", json={"title": "Legacy"})["id"]
    with env.h.ctx.session() as s:
        record = s.get(tm.TeamTemplateInstall, out["install_id"])
        record.created_json = {**record.created_json, "projects": {"p1": project_id}}
    env.req("PATCH", f"/autopilots/{out['created']['autopilots'][0]['id']}", json={"project_id": project_id})
    autopilot_id = out["created"]["autopilots"][0]["id"]
    lead_id = out["created"]["employees"][0]["id"]
    env.req("PATCH", f"/employees/{lead_id}",
            json={"access": "members", "access_members": [env.carol["id"]]})
    env.req("PATCH", f"/projects/{project_id}", json={"visibility": "private", "title": "Internal project"})
    env.req("PATCH", f"/autopilots/{autopilot_id}", json={"title": "Internal automation"})
    history_url = f"/spaces/{env.dst}/template-installs"
    [owner] = env.req("GET", history_url)
    [admin] = env.req("GET", history_url, env.carol)
    [employee] = env.tool(env.token(lead_id, env.dst), "template_installs_list", {}).json()["result"]["installs"]
    assert {i["name"] for i in owner["items"]} >= {"Internal project", "Internal automation"}
    for record in (admin, employee):
        assert {i["key"] for i in record["items"]} == {"s1", "e1", "e2", "q1", "w1"}

    undone = env.req("POST", f"/template-installs/{out['install_id']}/undo", env.carol)
    assert undone["status"] == "undone"
    assert all(i["kind"] not in ("project", "autopilot") for i in undone["items"] + undone["removed"] + undone["kept"])
    assert env.req("GET", f"/projects/{project_id}")["visibility"] == "private"
    autopilot = env.req("GET", f"/autopilots/{autopilot_id}")
    assert autopilot["status"] == "paused" and autopilot["project_id"] == project_id


def test_existing_template_installs_original_snapshot_then_republishes_with_current_types(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    old = {kind: tpl["content"][kind] for kind in ("skills", "employees", "squads")}
    old["skills"] = [{k: v for k, v in skill.items() if k != "label_keys"} for skill in old["skills"]]
    old_steps = [{**step, "handler": {"type": "none"}} if step["handler"]["type"] == "member" else step
                 for step in tpl["content"]["workflows"][0]["steps"]]
    old.update(
        projects=[{"key": "p1", "title": "Site", "description": "A site", "icon": "", "priority": "medium",
                   "lead_key": "e1", "workflow_key": "w1"}],
        workflows=[{"key": "w1", "name": "Ship", "description": "", "steps": old_steps}],
        autopilots=[{k: v for k, v in tpl["content"]["autopilots"][0].items() if k != "bindings"}],
        goals=[{"key": "g1", "title": "Release", "description": "Ship it", "scope": "src", "constraints": "CI",
                "done_when": "CI passed", "stop_if": "API changes", "owner": {"type": "squad", "key": "q1"},
                "token_budget": 12345}],
    )
    old["autopilots"][0]["project_key"] = "p1"
    with env.h.ctx.session() as s:
        row = s.get(tm.TeamTemplate, tpl["id"])
        row.content_json = old
        row.summary_json = {k: len(v) for k, v in old.items() if k != "workflows"}
        row.source_ids_json = {"project_ids": [ids["project"]], "goal_ids": ["old-goal"]}

    preview = env.req("POST", f"/templates/{tpl['id']}/preview", json={"space_id": env.dst})
    assert {i["kind"] for i in preview["items"]} >= {"project", "goal", "autopilot", "squad", "skill", "employee"}
    out = env.req("POST", f"/templates/{tpl['id']}/install", json={"space_id": env.dst, "items": env.items(tpl["id"])})
    made = out["created"]
    project = env.req("GET", f"/projects/{made['projects'][0]['id']}")
    flow = env.req("GET", f"/workflows/{project['workflow_id']}")
    assert any(st["handler"].get("id") == made["employees"][1]["id"] for st in flow["steps"])
    assert project["lead_id"] == made["employees"][0]["id"]
    assert env.req("GET", f"/autopilots/{made['autopilots'][0]['id']}")["project_id"] == project["id"]
    goal = env.req("GET", f"/goals/{made['goals'][0]['id']}")
    assert (goal["scope"], goal["constraints"], goal["done_when"], goal["stop_if"], goal["token_budget"]) == (
        "src", "CI", "CI passed", "API changes", 12345)
    assert (goal["owner_id"], goal["pause_reason"], goal["iteration_count"]) == (made["squads"][0]["id"], "installed", 0)
    assert env.req("GET", f"/templates/{tpl['id']}")["content"] == old

    for field in ("project_ids", "goal_ids"):
        body = {"name": "Invalid", "skill_ids": [ids["skill"]], field: ["old-id"]}
        for path in (f"/spaces/{env.src}/templates", f"/templates/{tpl['id']}/versions"):
            bad = env.call("POST", path, json=body)
            assert (bad.status_code, bad.json()["code"]) == (400, "template_invalid")
    next_version = env.req("POST", f"/templates/{tpl['id']}/versions", json={"name": "New", "skill_ids": [ids["skill"]]})
    assert next_version["version"] == 2 and set(next_version["content"]) == {
        "skills", "employees", "squads", "autopilots", "workflows", "labels", "skill_labels", "quick_actions", "views"}
    [record] = env.req("GET", f"/spaces/{env.dst}/template-installs")
    assert (record["template_version"], record["latest_version"]) == (1, 2)
    assert {"project", "goal"} <= {i["kind"] for i in record["items"]}
    undone = env.req("POST", f"/template-installs/{record['id']}/undo")
    assert undone["kept"] == []
    assert {"project", "goal", "autopilot", "employee", "skill", "squad"} <= {i["kind"] for i in undone["removed"]}
    with env.h.ctx.session() as s:
        assert s.get(tm.TeamGoal, goal["id"]) is None
        assert s.get(tm.TeamWorkflow, flow["id"]) is None


def test_snapshot_without_skill_labels_installs_without_reading_live_source_labels(env: Env) -> None:
    base = f"/spaces/{env.src}"
    skill = env.req("POST", base + "/skills", json={"name": "review"})["id"]
    tpl = env.req("POST", base + "/templates", json={"name": "Old template", "skill_ids": [skill]})
    with env.h.ctx.session() as session:
        row = session.get(tm.TeamTemplate, tpl["id"])
        old_content = {k: v for k, v in row.content_json.items() if k != "skill_labels"}
        old_content["skills"] = [{k: v for k, v in item.items() if k != "label_keys"} for item in old_content["skills"]]
        row.content_json = old_content
        row.summary_json = {k: len(v) for k, v in old_content.items()}
        row.source_ids_json = {"skill_ids": [skill]}

    added = env.req("POST", base + "/labels", json={"name": "Later", "color": "#112233", "resource_type": "skill"})
    env.req("POST", f"/skills/{skill}/labels", json={"label_id": added["id"]})
    install = env.req("POST", f"/templates/{tpl['id']}/install",
                      json={"space_id": env.dst, "items": env.items(tpl["id"])})
    assert [s["name"] for s in install["created"]["skills"]] == ["review"]
    local_id = install["created"]["skills"][0]["id"]
    assert env.req("GET", f"/skills/{local_id}/labels") == []
    assert env.req("GET", f"/templates/{tpl['id']}")["content"] == old_content


def test_publish_new_version(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    assert tpl["version"] == 1
    env.req("POST", f"/templates/{tpl['id']}/install", env.carol,
            json={"space_id": env.dst, "items": env.items(tpl["id"], env.carol)})
    body = {"name": "Starter v2", "description": "one skill", "skill_ids": [ids["skill"]]}
    assert env.call("POST", f"/templates/{tpl['id']}/versions", user=env.carol, json=body).status_code == 404
    assert env.call("POST", f"/templates/{tpl['id']}/versions", user=env.bob, json=body).status_code == 403
    assert env.call("POST", f"/templates/{tpl['id']}/versions",
                    json={"name": "x"}).json()["code"] == "template_empty"
    v2 = env.req("POST", f"/templates/{tpl['id']}/versions", json=body)
    assert (v2["version"], v2["name"], v2["summary"]["skills"], v2["summary"]["employees"]) == (
        2, "Starter v2", 1, 0)
    assert v2["source_ids"]["skill_ids"] == [ids["skill"]] and v2["install_count"] == 1
    assert "template:updated" in {e["type"] for e in env.h.delivered if e["space_id"] == env.src}
    [rec] = env.req("GET", f"/spaces/{env.dst}/template-installs", env.carol)
    assert (rec["template_version"], rec["latest_version"], rec["template_name"]) == (1, 2, "Starter v2")
    env.req("POST", f"/templates/{tpl['id']}/withdraw")
    assert env.call("POST", f"/templates/{tpl['id']}/versions", json=body).status_code == 404
    [rec] = env.req("GET", f"/spaces/{env.dst}/template-installs", env.carol)
    assert rec["latest_version"] is None


def test_employee_tools_install_and_undo(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids, employee_ids=[ids["dev"]], skill_ids=[ids["skill"]], squad_ids=[], workflow_ids=[],
                      autopilot_ids=[]).json()["result"]
    helper = env.req("POST", f"/spaces/{env.dst}/employees", env.carol,
                     json={"name": "Helper", "engine": "claude", "model": "m1"})["id"]
    token = env.token(helper, env.dst)
    listed = env.tool(token, "template_list", {}).json()["result"]["templates"]
    assert [t["id"] for t in listed] == [tpl["id"]]
    pv = env.tool(token, "template_preview", {"template_id": tpl["id"]}).json()["result"]
    assert {i["key"] for i in pv["items"]} == {"e1", "s1"}
    # 没开「允许管理数字员工」看不到安装工具
    r = env.tool(token, "template_install", {"template_id": tpl["id"], "engine": "codex", "model": "gpt-x"})
    assert (r.status_code, r.json()["code"]) == (404, "UNKNOWN_TOOL")
    with env.h.ctx.session() as s:
        s.get(tm.TeamEmployee, helper).allow_manage_employees = True
    r = env.tool(token, "template_install", {"template_id": tpl["id"], "engine": "codex", "model": "gpt-x",
                                             "skip": ["s1"], "names": {"e1": "Dev 2"}})
    assert r.status_code == 200, r.text
    created = r.json()["result"]["created"]
    assert [c["name"] for c in created["employees"]] == ["Dev 2"] and created["skills"] == []
    emp = env.req("GET", f"/employees/{created['employees'][0]['id']}", env.carol)
    assert (emp["owner_id"], emp["engine"]) == (env.carol["id"], "codex")
    [rec] = env.tool(token, "template_installs_list", {}).json()["result"]["installs"]
    r = env.tool(token, "template_install_undo", {"install_id": rec["id"]})
    assert r.status_code == 200, r.text
    assert [x["name"] for x in r.json()["result"]["removed"]] == ["Dev 2"]


def test_solo_user_lists_installs_and_undoes_templates_as_themselves(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids, employee_ids=[ids["dev"]], skill_ids=[], squad_ids=[], workflow_ids=[],
                      autopilot_ids=[]).json()["result"]

    def solo(user: dict) -> str:
        r = env.h.client.post("/team/v1/me/solo-token", json={"session_id": "solo-1"}, headers=user["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["token"]

    alice, bob = solo(env.alice), solo(env.bob)
    assert [t["id"] for t in env.tool(alice, "template_list", {}).json()["result"]["templates"]] == [tpl["id"]]
    assert env.tool(alice, "template_get", {"template_id": tpl["id"]}).status_code == 200
    pv = env.tool(alice, "template_preview", {"template_id": tpl["id"], "space": "dst"}).json()["result"]
    assert {i["key"] for i in pv["items"]} == {"e1"}
    # dst 的普通成员看得见安装工具，但装不了（和界面一样只有 owner / admin 能装）
    r = env.tool(bob, "template_install", {"template_id": tpl["id"], "space": "dst", "engine": "codex",
                                           "model": "gpt-x"})
    assert (r.status_code, r.json()["code"]) == (403, "template_install_forbidden")
    r = env.tool(alice, "template_install", {"template_id": tpl["id"], "space": "dst", "engine": "codex",
                                             "model": "gpt-x", "names": {"e1": "Dev Solo"}})
    assert r.status_code == 200, r.text
    emp = r.json()["result"]["created"]["employees"][0]
    assert env.req("GET", f"/employees/{emp['id']}")["owner_id"] == env.alice["id"]
    [rec] = env.tool(alice, "template_installs_list", {"space": "dst"}).json()["result"]["installs"]
    r = env.tool(alice, "template_install_undo", {"install_id": rec["id"], "space": "dst"})
    assert r.status_code == 200, r.text
    assert [x["name"] for x in r.json()["result"]["removed"]] == ["Dev Solo"]


def test_startup_drops_retired_install_columns() -> None:
    """旧库的安装记录表带 NOT NULL 的 engine / model：启动时删掉，新记录才插得进去；存量行补上版本和状态。"""
    from sqlalchemy import inspect, text

    from team_harness import sqlite_control_store

    store = sqlite_control_store()
    with store.engine.begin() as conn:
        conn.execute(text("DROP TABLE team_template_installs"))
        conn.execute(text("CREATE TABLE team_template_installs (id VARCHAR(64) PRIMARY KEY, template_id VARCHAR(64) "
                          "NOT NULL, space_id VARCHAR(64) NOT NULL, installed_by VARCHAR(64) NOT NULL, engine "
                          "VARCHAR(16) NOT NULL, model VARCHAR(256) NOT NULL, created_json JSON NOT NULL, "
                          "created_at VARCHAR(40) NOT NULL)"))
        conn.execute(text("INSERT INTO team_template_installs VALUES ('ttpi_old', 't', 's', 'u', 'claude', 'm', "
                          "'{}', '2026-01-01T00:00:00Z')"))
    store._add_missing_team_columns()
    cols = {c["name"] for c in inspect(store.engine).get_columns("team_template_installs")}
    assert {"engine", "model"}.isdisjoint(cols) and {"template_version", "status", "undone_at"} <= cols
    with store._session() as s:
        old = s.get(tm.TeamTemplateInstall, "ttpi_old")
        assert (old.template_version, old.status) == (1, "installed")
        s.add(tm.TeamTemplateInstall(id="ttpi_new", template_id="t", space_id="s", installed_by="u",
                                     created_json={}, created_at=iso()))
