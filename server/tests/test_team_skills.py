"""第 12 项控制面：Skills（CRUD、导入、挂载、领取包、数字员工工具）。"""

from __future__ import annotations

import io
import json
import uuid
import zipfile
from typing import Any

import pytest

from awb_cp.team import models as tm
from awb_cp.team import skills as sk
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from team_harness import TeamHarness


class Env:
    def __init__(self, node_handler: Any = None) -> None:
        self.h = h = TeamHarness(node_handler=node_handler)
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"}, headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        self.space = r.json()["result"]["id"]
        for user, role in ((self.bob, "member"), (self.carol, "admin")):
            r = h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": user["id"], "role": role},
                              headers=self.alice["headers"])
            assert r.status_code == 200, r.text

    def req(self, method: str, path: str, user: dict, body: Any = None) -> Any:
        return self.h.client.request(method, path, json=body, headers=user["headers"])

    def ok(self, method: str, path: str, user: dict, body: Any = None) -> Any:
        r = self.req(method, path, user, body)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def skill(self, user: dict, name: str = "review", **body: Any) -> dict:
        return self.ok("POST", f"/team/v1/spaces/{self.space}/skills", user, {"name": name, **body})

    def employee(self, owner: dict, name: str = "Eve", **body: Any) -> dict:
        return self.ok("POST", f"/team/v1/spaces/{self.space}/employees", owner,
                       {"name": name, "engine": "claude", "model": "m1", "access": "space", **body})

    def upload(self, user: dict, data: bytes, filename: str = "x.skill") -> str:
        r = self.h.client.post(f"/team/v1/spaces/{self.space}/blobs", content=data,
                               headers={**user["headers"], "X-Filename": filename})
        assert r.status_code == 200, r.text
        return r.json()["result"]["id"]

    def token(self, employee_id: str) -> str:
        run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=self.space, employee_id=employee_id, kind="issue", status="running",
                             trigger_source="assign", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                             context_json={}, issue_snapshot_json={}, engine="claude",
                             originator_user_id=self.alice["id"], created_at=iso()))
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=employee_id,
                                  space_id=self.space, expires_at=iso_after(3600), created_at=iso()))
        return token

    def tool(self, token: str, name: str, args: dict) -> Any:
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                                  headers=self.h.default_node["headers"])

    def events(self, user: dict, kind: str) -> list[dict]:
        events = self.h.events_for(user)
        return [e for e in events if e["type"] == kind]


def _zip(files: dict[str, str | bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 单元：SKILL.md 头、路径
# ---------------------------------------------------------------------------


def test_frontmatter_parse_and_ensure() -> None:
    assert sk.parse_frontmatter("---\nname: a\ndescription: |\n  hello\n---\nbody") == ("a", "hello")
    assert sk.parse_frontmatter("no header") == ("", "")
    synth = sk.ensure_frontmatter("Do X.", "team-x", 'say "hi"')
    assert sk.parse_frontmatter(synth) == ("team-x", 'say "hi"') and synth.endswith("Do X.")
    kept = "---\nname: mine\ndescription: d\nallowed-tools: Bash\n---\nbody"
    assert sk.ensure_frontmatter(kept, "team-x", "other") == kept
    added = sk.ensure_frontmatter("---\nallowed-tools: Bash\n---\nbody", "team-x", "desc")
    assert sk.parse_frontmatter(added) == ("team-x", "desc") and "allowed-tools: Bash" in added
    broken = sk.ensure_frontmatter("---\n: [bad\n---\nbody", "team-x", "")
    assert sk.parse_frontmatter(broken)[0] == "team-x" and broken.endswith("body")


def test_clean_path() -> None:
    assert sk.clean_path("a\\b/./c.md") == "a/b/c.md"
    for bad in ("", "/etc/passwd", "../x", "a/../../x", "C:/x", "a\x00b", "refs/../x.md", "a/", "refs/a.md/"):
        assert sk.clean_path(bad) is None, bad


# ---------------------------------------------------------------------------
# CRUD 与权限
# ---------------------------------------------------------------------------


def test_any_member_creates_creator_and_admins_manage() -> None:
    e = Env()
    outsider = e.h.add_user("dave")
    s = e.skill(e.bob, "review", description="Review code", content="# Review",
                files=[{"path": "SKILL.md", "content": "ignored"}, {"path": "refs/a.md", "content": "A"}])
    assert (s["created_by"], s["can_manage"], s["content"]) == (e.bob["id"], True, "# Review")
    assert [f["path"] for f in s["files"]] == ["refs/a.md"]  # SKILL.md 是保留路径
    assert e.req("POST", f"/team/v1/spaces/{e.space}/skills", e.alice, {"name": "review"}).status_code == 409
    assert e.req("POST", f"/team/v1/spaces/{e.space}/skills", e.alice,
                 {"name": "x", "files": [{"path": "../x", "content": ""}]}).status_code == 400
    listed = e.ok("GET", f"/team/v1/spaces/{e.space}/skills", e.alice)
    assert [(x["name"], "content" in x, x["can_manage"]) for x in listed] == [("review", False, True)]
    assert e.req("GET", f"/team/v1/skills/{s['id']}", outsider).status_code == 404
    assert e.req("GET", f"/team/v1/spaces/{e.space}/skills", outsider).status_code == 404

    alice_own = e.skill(e.alice, "alice-only")
    assert e.req("PUT", f"/team/v1/skills/{alice_own['id']}", e.bob, {"content": "x"}).status_code == 403
    assert e.req("DELETE", f"/team/v1/skills/{alice_own['id']}", e.bob).status_code == 403
    upd = e.ok("PUT", f"/team/v1/skills/{s['id']}", e.carol, {"name": "review2", "content": "# v2"})
    assert (upd["name"], upd["content"], [f["path"] for f in upd["files"]]) == ("review2", "# v2", ["refs/a.md"])
    assert e.req("PUT", f"/team/v1/skills/{s['id']}", e.bob, {"name": "alice-only"}).status_code == 409

    f = e.ok("PUT", f"/team/v1/skills/{s['id']}/files", e.bob, {"path": "templates/r.md", "content": "T"})
    assert e.req("PUT", f"/team/v1/skills/{s['id']}/files", e.bob,
                 {"path": "skill.md", "content": "x"}).json()["code"] == "team_skill_file_reserved"
    assert e.req("PUT", f"/team/v1/skills/{alice_own['id']}/files", e.bob,
                 {"path": "a.md", "content": "x"}).status_code == 403
    assert [x["path"] for x in e.ok("GET", f"/team/v1/skills/{s['id']}/files", e.alice)] == ["refs/a.md",
                                                                                              "templates/r.md"]
    e.ok("DELETE", f"/team/v1/skills/{s['id']}/files/{f['id']}", e.bob)
    assert [x["path"] for x in e.ok("GET", f"/team/v1/skills/{s['id']}", e.bob)["files"]] == ["refs/a.md"]
    assert {ev["payload"]["skill"]["name"] for ev in e.events(e.alice, "skill:created")} == {"review", "alice-only"}
    assert e.events(e.alice, "skill:updated")


# ---------------------------------------------------------------------------
# 导入
# ---------------------------------------------------------------------------


def test_archive_import_roots_on_shallowest_skill_md_and_filters_noise() -> None:
    e = Env()
    blob = e.upload(e.bob, _zip({
        "wrap/SKILL.md": "---\nname: pdf-helper\ndescription: PDFs\n---\nUse it.",
        "wrap/scripts/run.sh": "echo hi",
        "wrap/nested/SKILL.md": "nested is never a file",
        "wrap/.DS_Store": "x",
        "__MACOSX/wrap/._run.sh": "x",
        "wrap/LICENSE": "MIT",
        "wrap/logo.png": b"\x89PNG",
        "other/readme.md": "outside the root",
    }), "pdf.skill")
    r = e.ok("POST", f"/team/v1/spaces/{e.space}/skills/import", e.bob, {"blob_id": blob})
    assert r["status"] == "created"
    s = r["skill"]
    assert (s["name"], s["description"], s["content"]) == ("pdf-helper", "PDFs",
                                                            "---\nname: pdf-helper\ndescription: PDFs\n---\nUse it.")
    assert [f["path"] for f in s["files"]] == ["scripts/run.sh"]

    # 没 name 字段：用包里的外层目录名，再不行用文件名
    blob2 = e.upload(e.bob, _zip({"SKILL.md": "plain"}), "my-tool.zip")
    assert e.ok("POST", f"/team/v1/spaces/{e.space}/skills/import", e.bob,
                {"blob_id": blob2})["skill"]["name"] == "my-tool"
    bad = e.upload(e.bob, _zip({"a.md": "x"}))
    assert e.req("POST", f"/team/v1/spaces/{e.space}/skills/import", e.bob,
                 {"blob_id": bad}).json()["code"] == "team_skill_archive_invalid"
    notzip = e.upload(e.bob, b"hello")
    assert e.req("POST", f"/team/v1/spaces/{e.space}/skills/import", e.bob, {"blob_id": notzip}).status_code == 400


def test_import_name_conflict_strategies() -> None:
    e = Env()
    first = e.skill(e.bob, "dup", content="old")
    pkg = _zip({"SKILL.md": "---\nname: dup\ndescription: new\n---\nnew", "a.md": "A"})
    path = f"/team/v1/spaces/{e.space}/skills/import"

    r = e.req("POST", path, e.bob, {"blob_id": e.upload(e.bob, pkg)})
    assert r.status_code == 409 and r.json()["data"]["existing_skill"] == {
        "id": first["id"], "name": "dup", "created_by": e.bob["id"], "can_overwrite": True}
    assert e.ok("POST", path, e.bob, {"blob_id": e.upload(e.bob, pkg), "on_conflict": "skip"})["status"] == "skipped"
    renamed = e.ok("POST", path, e.alice, {"blob_id": e.upload(e.alice, pkg), "on_conflict": "rename"})
    assert (renamed["status"], renamed["skill"]["name"]) == ("created", "dup-2")
    # 覆盖只给创建者：空间 owner 也不行
    r = e.req("POST", path, e.alice, {"blob_id": e.upload(e.alice, pkg), "on_conflict": "overwrite"})
    assert r.status_code == 403 and r.json()["code"] == "team_skill_overwrite_forbidden"
    emp = e.employee(e.bob)
    e.ok("POST", f"/team/v1/employees/{emp['id']}/skills/add", e.bob, {"skill_ids": [first["id"]]})
    over = e.ok("POST", path, e.bob, {"blob_id": e.upload(e.bob, pkg), "on_conflict": "overwrite"})
    assert (over["status"], over["skill"]["id"], over["skill"]["content"], over["skill"]["description"]) == (
        "updated", first["id"], "---\nname: dup\ndescription: new\n---\nnew", "new")
    assert [f["path"] for f in over["skill"]["files"]] == ["a.md"]
    assert [x["id"] for x in over["skill"]["employees"]] == [emp["id"]]  # 身份和挂载都保留
    assert e.req("POST", path, e.bob, {"blob_id": "x", "on_conflict": "nope"}).status_code == 400


class FakeWeb:
    """替身外网：url -> bytes | 状态码。"""

    def __init__(self, routes: dict[str, Any]) -> None:
        self.routes = routes
        self.seen: list[str] = []

    def __call__(self, _fetcher: Any, url: str, *, limit: int = sk.MAX_FILE_BYTES) -> bytes:
        self.seen.append(url)
        value = self.routes.get(url)
        if value is None:
            raise sk.TeamNotFound(f"not found: {url}", "team_skill_import_not_found")
        return value if isinstance(value, bytes) else json.dumps(value).encode() if not isinstance(value, str) \
            else value.encode()


GH_TREE = {"tree": [
    {"path": "skills/lint/SKILL.md", "type": "blob", "size": 10},
    {"path": "skills/lint/rules/a.md", "type": "blob", "size": 3},
    {"path": "skills/lint/icon.png", "type": "blob", "size": 3},
    {"path": "skills/other/SKILL.md", "type": "blob", "size": 3},
    {"path": "README.md", "type": "blob", "size": 3},
]}
RAW = "https://raw.githubusercontent.com/acme/kit/main/"


def test_url_import_github_skills_sh_and_refresh(monkeypatch) -> None:
    e = Env()
    web = FakeWeb({
        "https://api.github.com/repos/acme/kit": {"default_branch": "main"},
        "https://api.github.com/repos/acme/kit/git/trees/main?recursive=1": GH_TREE,
        RAW + "skills/lint/SKILL.md": "---\nname: lint\ndescription: Lint it\n---\nv1",
        RAW + "skills/lint/rules/a.md": "rule",
    })
    monkeypatch.setattr(sk._Fetcher, "get", lambda self, url, limit=sk.MAX_FILE_BYTES: web(self, url, limit=limit))
    path = f"/team/v1/spaces/{e.space}/skills/import"
    s = e.ok("POST", path, e.bob, {"url": "https://github.com/acme/kit/tree/main/skills/lint"})["skill"]
    assert (s["name"], s["description"], s["content"].endswith("v1")) == ("lint", "Lint it", True)
    assert [f["path"] for f in s["files"]] == ["rules/a.md"]  # 二进制跳过
    assert s["origin"] == {"type": "github", "source_url": "https://github.com/acme/kit/tree/main/skills/lint",
                           "owner": "acme", "repo": "kit", "ref": "main", "path": "skills/lint"}
    assert not any("icon.png" in u for u in web.seen)

    # 仓库根没有 SKILL.md、又有多个 skill → 让用户给具体目录
    r = e.req("POST", path, e.bob, {"url": "github.com/acme/kit"})
    assert r.status_code == 400 and "2 skills" in r.json()["error"]
    s2 = e.ok("POST", path, e.bob, {"url": "https://skills.sh/acme/kit/lint", "on_conflict": "rename"})["skill"]
    assert (s2["name"], s2["origin"]["type"]) == ("lint-2", "skills_sh")

    web.routes[RAW + "skills/lint/SKILL.md"] = "---\nname: lint\ndescription: Lint v2\n---\nv2"
    web.routes[RAW + "skills/lint/rules/a.md"] = "rule2"
    emp = e.employee(e.bob)
    e.ok("POST", f"/team/v1/employees/{emp['id']}/skills/add", e.bob, {"skill_ids": [s["id"]]})
    assert e.req("POST", f"/team/v1/skills/{s['id']}/refresh", e.alice).status_code == 200  # owner 也能更新
    fresh = e.ok("GET", f"/team/v1/skills/{s['id']}", e.bob)
    assert (fresh["description"], fresh["content"].endswith("v2"), fresh["files"][0]["content"]) == (
        "Lint v2", True, "rule2")
    assert [x["id"] for x in fresh["employees"]] == [emp["id"]]
    manual = e.skill(e.bob, "manual")
    assert e.req("POST", f"/team/v1/skills/{manual['id']}/refresh",
                 e.bob).json()["code"] == "team_skill_not_refreshable"

    r = e.req("POST", path, e.bob, {"url": "https://example.com/SKILL.md"})
    assert r.json()["code"] == "team_skill_import_unsupported"


def test_url_import_without_internet_says_so(monkeypatch) -> None:
    e = Env()

    def offline(*_a: Any, **_k: Any) -> Any:
        raise OSError("Network is unreachable")

    monkeypatch.setattr(sk.urllib.request, "urlopen", offline)
    r = e.req("POST", f"/team/v1/spaces/{e.space}/skills/import", e.bob, {"url": "https://skills.sh/a/b/c"})
    assert r.status_code == 502 and r.json()["code"] == "team_skill_import_unavailable"
    assert "could not reach api.github.com" in r.json()["error"] and ".zip" in r.json()["error"]


def test_copy_from_employee_workspace_is_owner_only() -> None:
    calls: list[tuple[str, dict]] = []

    def node(node_id: str, method: str, params: dict) -> Any:
        calls.append((method, params))
        if method == "team_skill_list_local":
            return {"skills": [{"name": "notes", "description": "N", "provider": "claude",
                                "path": ".claude/skills/notes"}]}
        if method == "team_skill_read_local":
            return {"name": "notes", "provider": "claude", "path": ".claude/skills/notes",
                    "content": "Take notes.", "files": [{"path": "t/a.md", "content": "A"},
                                                         {"path": "../evil", "content": "x"}]}
        return TeamHarness.default_node_handler(node_id, method, params)

    e = Env(node)
    emp = e.employee(e.bob)
    listed = e.ok("GET", f"/team/v1/employees/{emp['id']}/local-skills", e.alice)
    assert listed[0]["name"] == "notes" and calls[-1] == ("team_skill_list_local", {"user_id": emp["id"]})
    body = {"employee_id": emp["id"], "path": ".claude/skills/notes"}
    path = f"/team/v1/spaces/{e.space}/skills/import-local"
    assert e.req("POST", path, e.alice, body).status_code == 403  # 空间 owner 也不行
    r = e.ok("POST", path, e.bob, body)
    s = r["skill"]
    assert (r["status"], s["name"], s["content"], [f["path"] for f in s["files"]]) == (
        "created", "notes", "Take notes.", ["t/a.md"])
    assert s["origin"] == {"type": "runtime_local", "employee_id": emp["id"], "provider": "claude",
                           "source_path": ".claude/skills/notes"}
    assert calls[-1] == ("team_skill_read_local", {"path": ".claude/skills/notes", "user_id": emp["id"]})
    assert e.req("POST", path, e.bob, body).status_code == 409


def test_copy_from_my_solo_reads_my_own_home() -> None:
    calls: list[tuple[str, dict]] = []

    def node(node_id: str, method: str, params: dict) -> Any:
        calls.append((method, params))
        if method == "team_skill_list_local":
            return {"skills": [{"name": "notes", "description": "N", "provider": "agents",
                                "path": ".agents/skills/notes"}]}
        if method == "team_skill_read_local":
            return {"name": "notes", "provider": "agents", "path": ".agents/skills/notes",
                    "content": "Take notes.", "files": [{"path": "t/a.md", "content": "A"}]}
        return TeamHarness.default_node_handler(node_id, method, params)

    e = Env(node)
    emp = e.employee(e.bob)
    listed = e.ok("GET", "/team/v1/me/local-skills", e.bob)
    assert listed[0]["name"] == "notes" and calls[-1] == ("team_skill_list_local", {"user_id": e.bob["id"]})
    path = f"/team/v1/spaces/{e.space}/skills/import-local"
    for bad in ({"path": "x"}, {"mine": True}, {"mine": True, "employee_id": emp["id"], "path": "x"},
                {"mine": "yes", "path": "x"}):
        assert e.req("POST", path, e.bob, bad).status_code == 400, bad
    s = e.ok("POST", path, e.bob, {"mine": True, "path": ".agents/skills/notes"})["skill"]
    assert (s["name"], s["content"], [f["path"] for f in s["files"]]) == ("notes", "Take notes.", ["t/a.md"])
    assert s["origin"] == {"type": "solo", "provider": "agents", "source_path": ".agents/skills/notes"}
    assert calls[-1] == ("team_skill_read_local", {"path": ".agents/skills/notes", "user_id": e.bob["id"]})


# ---------------------------------------------------------------------------
# 挂载与领取包
# ---------------------------------------------------------------------------


def test_mounts_need_employee_manage_and_payload_has_enabled_only() -> None:
    e = Env()
    emp = e.employee(e.alice)
    a = e.skill(e.bob, "代码审查", description="审查")
    b = e.skill(e.bob, "lint")
    c = e.skill(e.bob, "LINT ")  # 名字不同、slug 相同
    base = f"/team/v1/employees/{emp['id']}/skills"
    assert e.req("POST", f"{base}/add", e.bob, {"skill_ids": [a["id"]]}).status_code == 403
    other = e.h.add_user("dave")
    assert e.req("GET", base, other).status_code == 404
    assert e.req("POST", f"{base}/add", e.alice, {"skill_ids": ["nope"]}).status_code == 400
    got = e.ok("POST", f"{base}/add", e.alice, {"skill_ids": [a["id"], b["id"]]})
    assert [(x["name"], x["enabled"]) for x in got] == [("lint", True), ("代码审查", True)]
    e.ok("PUT", f"{base}/{b['id']}/enabled", e.carol, {"enabled": False})
    got = e.ok("PUT", base, e.alice, {"skill_ids": [b["id"], c["id"]]})  # 整体设置：a 卸下，b 保持停用
    assert [(x["name"], x["enabled"]) for x in got] == [("LINT", True), ("lint", False)]
    e.ok("POST", f"{base}/add", e.alice, {"skill_ids": [a["id"]]})
    e.ok("PUT", f"{base}/{b['id']}/enabled", e.alice, {"enabled": True})
    assert e.ok("GET", f"/team/v1/employees/{emp['id']}", e.bob)["skills"][0]["enabled"] is True
    assert e.events(e.bob, "employee:updated")
    assert e.ok("GET", f"/team/v1/skills/{a['id']}", e.bob)["employees"][0]["can_manage"] is False
    assert e.ok("GET", f"/team/v1/spaces/{e.space}/skills", e.bob)[0]["employee_count"] == 1

    e.ok("PUT", f"{base}/{b['id']}/enabled", e.alice, {"enabled": False})
    with e.h.ctx.session() as s:
        payload = e.h.ctx.services["skills"].employee_skills_payload(s, emp["id"])
    assert [(p["name"], p["slug"]) for p in payload] == [("LINT", "lint"), ("代码审查", f"skill-{a['id'][-8:]}")]
    assert sk.parse_frontmatter(payload[1]["content"]) == (f"team-skill-{a['id'][-8:]}", "审查")

    e.ok("DELETE", f"{base}/{c['id']}", e.alice)
    assert e.req("DELETE", f"{base}/{c['id']}", e.alice).status_code == 404
    e.ok("DELETE", f"/team/v1/skills/{a['id']}", e.bob)  # 删除即从所有数字员工上卸载
    assert [x["name"] for x in e.ok("GET", base, e.bob)] == ["lint"]
    assert e.events(e.bob, "skill:deleted")[0]["payload"] == {"skill_id": a["id"]}
    with e.h.ctx.session() as s:
        assert s.query(tm.TeamSkillFile).filter_by(skill_id=a["id"]).count() == 0


# ---------------------------------------------------------------------------
# 数字员工工具
# ---------------------------------------------------------------------------


def test_tools_act_with_owner_permissions() -> None:
    e = Env()
    emp = e.employee(e.bob)  # 所有者 bob 是普通成员
    token = e.token(emp["id"])
    r = e.tool(token, "skill_create", {"name": "from-ai", "content": "do", "files": [{"path": "a.md",
                                                                                      "content": "A"}]})
    assert r.status_code == 200, r.text
    made = r.json()["result"]
    assert (made["created_by"], made["files"][0]["path"]) == (e.bob["id"], "a.md")
    created_ev = e.events(e.alice, "skill:created")[-1]
    assert (created_ev["actor_type"], created_ev["actor_id"]) == ("employee", emp["id"])

    alice_skill = e.skill(e.alice, "alice-skill", content="secret sauce")
    assert e.tool(token, "skill_update", {"skill_id": "alice-skill", "expected_version": 1,
                                          "content": "x"}).status_code == 403
    assert e.tool(token, "skill_files_upsert", {"skill_id": alice_skill["id"], "expected_version": 1, "path": "x.md",
                                                "content": "x"}).status_code == 403
    assert e.tool(token, "skill_update", {"skill_id": "from-ai", "expected_version": 1,
                                          "description": "d"}).json()["result"]["description"] == "d"
    e.tool(token, "skill_files_upsert", {"skill_id": "from-ai", "expected_version": 2, "path": "b.md", "content": "B"})
    files = e.tool(token, "skill_files_list", {"skill_id": "from-ai"}).json()["result"]["files"]
    assert [(f["path"], "content" in f) for f in files] == [("a.md", False), ("b.md", False)]
    got = e.tool(token, "skill_get", {"skill_id": "alice-skill", "with_content": True}).json()["result"]
    assert got["content"] == "secret sauce"
    assert "content" not in e.tool(token, "skill_get", {"skill_id": "alice-skill"}).json()["result"]
    assert [x["name"] for x in e.tool(token, "skill_list", {}).json()["result"]["skills"]] == ["alice-skill",
                                                                                              "from-ai"]

    r = e.tool(token, "employee_skills_add", {"employee_id": emp["id"], "skill_ids": ["from-ai", "alice-skill"]})
    assert [x["name"] for x in r.json()["result"]["skills"]] == ["alice-skill", "from-ai"]
    r = e.tool(token, "employee_skills_set", {"employee_id": emp["name"], "skill_ids": ["from-ai"]})
    assert [x["name"] for x in r.json()["result"]["skills"]] == ["from-ai"]
    alice_emp = e.employee(e.alice, "Ada")
    assert e.tool(token, "employee_skills_add", {"employee_id": alice_emp["id"],
                                                 "skill_ids": ["from-ai"]}).status_code == 403
    assert e.tool(token, "skill_get", {"skill_id": "nope"}).status_code == 404


def test_tools_import_delete_labels_and_file_delete(monkeypatch) -> None:
    """照 multica skill import / delete / label list|add|remove / files delete；按所有者的权限判。"""
    e = Env()
    emp = e.employee(e.bob)  # 所有者 bob 是普通成员
    token = e.token(emp["id"])

    def ok(name: str, args: dict) -> Any:
        r = e.tool(token, name, args)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    web = FakeWeb({
        "https://api.github.com/repos/acme/kit": {"default_branch": "main"},
        "https://api.github.com/repos/acme/kit/git/trees/main?recursive=1": GH_TREE,
        RAW + "skills/lint/SKILL.md": "---\nname: lint\ndescription: Lint it\n---\nv1",
        RAW + "skills/lint/rules/a.md": "rule",
    })
    monkeypatch.setattr(sk._Fetcher, "get", lambda self, url, limit=sk.MAX_FILE_BYTES: web(self, url, limit=limit))
    url = "https://github.com/acme/kit/tree/main/skills/lint"
    made = ok("skill_import", {"url": url})
    assert (made["status"], made["skill"]["name"], made["skill"]["created_by"]) == ("created", "lint", e.bob["id"])
    assert e.tool(token, "skill_import", {"url": url}).json()["code"] == "team_skill_name_taken"
    assert ok("skill_import", {"url": url, "on_conflict": "skip"})["status"] == "skipped"

    label = e.ok("POST", f"/team/v1/spaces/{e.space}/labels", e.bob,
                 {"name": "infra", "color": "#112233", "resource_type": "skill"})
    e.ok("POST", f"/team/v1/spaces/{e.space}/labels", e.bob, {"name": "bugs", "color": "#445566"})
    assert [x["id"] for x in ok("skill_label_add", {"skill_id": "lint", "label_id": "infra"})["labels"]] == [label["id"]]
    assert e.tool(token, "skill_label_add", {"skill_id": "lint", "label_id": "bugs"}).status_code == 404  # 任务标签
    assert [x["name"] for x in ok("skill_label_list", {"skill_id": "lint"})["labels"]] == ["infra"]
    assert ok("skill_label_remove", {"skill_id": "lint", "label_id": label["id"]})["labels"] == []

    file_id = made["skill"]["files"][0]["id"]
    assert e.tool(token, "skill_files_delete", {"skill_id": "lint", "expected_version": 9,
                                                "file_id": file_id}).status_code == 409
    gone = ok("skill_files_delete", {"skill_id": "lint", "expected_version": 1, "file_id": file_id})
    assert gone == {"deleted": file_id, "version": 2}
    assert ok("skill_files_list", {"skill_id": "lint"})["files"] == []

    alice_skill = e.skill(e.alice, "alice-skill")
    for name, args in (("skill_delete", {"skill_id": alice_skill["id"]}),
                       ("skill_label_add", {"skill_id": "alice-skill", "label_id": "infra"})):
        assert e.tool(token, name, args).status_code == 403, name
    e.ok("POST", f"/team/v1/employees/{emp['id']}/skills/add", e.bob, {"skill_ids": [made["skill"]["id"]]})
    assert ok("skill_delete", {"skill_id": "lint"}) == {"deleted": made["skill"]["id"]}
    assert [x["name"] for x in ok("skill_list", {})["skills"]] == ["alice-skill"]
    assert e.ok("GET", f"/team/v1/employees/{emp['id']}/skills", e.bob) == []


@pytest.mark.parametrize("name", ["", "x" * 129])
def test_name_validation(name: str) -> None:
    e = Env()
    assert e.req("POST", f"/team/v1/spaces/{e.space}/skills", e.bob, {"name": name}).status_code == 400


# ---------------------------------------------------------------------------
# Skill 标签、停用工位自带 skill
# ---------------------------------------------------------------------------


def test_skill_labels_are_separate_from_issue_labels() -> None:
    e = Env()
    s = e.skill(e.bob, "lint")
    skill_label = e.ok("POST", f"/team/v1/spaces/{e.space}/labels", e.bob,
                       {"name": "infra", "color": "#112233", "resource_type": "skill"})
    issue_label = e.ok("POST", f"/team/v1/spaces/{e.space}/labels", e.bob, {"name": "infra", "color": "#445566"})
    assert (skill_label["resource_type"], issue_label["resource_type"]) == ("skill", "issue")
    assert [x["id"] for x in e.ok("GET", f"/team/v1/spaces/{e.space}/labels", e.bob)] == [issue_label["id"]]
    assert [x["id"] for x in e.ok("GET", f"/team/v1/spaces/{e.space}/labels?resource_type=skill", e.bob)] == [
        skill_label["id"]]
    assert e.req("POST", f"/team/v1/spaces/{e.space}/labels", e.bob,
                 {"name": "Infra", "color": "#112233", "resource_type": "skill"}).status_code == 409
    base = f"/team/v1/skills/{s['id']}/labels"
    assert e.req("POST", base, e.bob, {"label_id": issue_label["id"]}).status_code == 404  # 任务标签挂不上 skill
    assert e.req("POST", base, e.alice, {"label_id": skill_label["id"]}).status_code == 200  # owner 能管
    assert e.req("DELETE", f"{base}/{skill_label['id']}", e.h.add_user("dave")).status_code == 404
    assert [x["name"] for x in e.ok("GET", base, e.bob)] == ["infra"]
    listed = e.ok("GET", f"/team/v1/spaces/{e.space}/labels?resource_type=skill", e.bob)
    assert [x["usage_count"] for x in listed] == [1]  # 管理页的「使用数」：Skill 标签数的是 skill，不数任务
    assert e.ok("GET", f"/team/v1/spaces/{e.space}/skills", e.bob)[0]["labels"][0]["id"] == skill_label["id"]
    issue = e.ok("POST", f"/team/v1/spaces/{e.space}/issues", e.bob, {"title": "T"})
    assert e.req("PATCH", f"/team/v1/issues/{issue['id']}", e.bob,
                 {"label_ids": [skill_label["id"]]}).json()["code"] == "team_label_not_found"
    assert e.ok("DELETE", f"{base}/{skill_label['id']}", e.bob) == []
    e.ok("POST", base, e.bob, {"label_id": skill_label["id"]})
    e.ok("DELETE", f"/team/v1/labels/{skill_label['id']}", e.bob)
    assert e.ok("GET", base, e.bob) == []


def test_disable_runtime_local_skill_per_employee() -> None:
    def node(node_id: str, method: str, params: dict) -> Any:
        if method != "team_skill_list_local":
            return TeamHarness.default_node_handler(node_id, method, params)
        return {"skills": [{"name": "notes", "description": "", "provider": "claude", "path": ".claude/skills/notes"},
                           {"name": "todo", "description": "", "provider": "agents", "path": ".agents/skills/todo"}]}

    e = Env(node)
    emp = e.employee(e.alice)
    path = f"/team/v1/employees/{emp['id']}/runtime-skills/enabled"
    assert e.req("PUT", path, e.bob, {"name": "notes", "enabled": False}).status_code == 403
    assert e.req("PUT", path, e.alice, {"name": "../x", "enabled": False}).status_code == 400
    assert e.ok("PUT", path, e.carol, {"name": "notes", "enabled": False}) == {"disabled_runtime_skills": ["notes"]}
    e.ok("PUT", path, e.alice, {"name": "todo", "enabled": False})
    listed = e.ok("GET", f"/team/v1/employees/{emp['id']}/local-skills", e.bob)
    assert [(x["name"], x["disabled"]) for x in listed] == [("notes", True), ("todo", True)]
    assert e.ok("PUT", path, e.alice, {"name": "notes", "enabled": True}) == {"disabled_runtime_skills": ["todo"]}
    assert e.events(e.bob, "employee:updated")


# ---------------------------------------------------------------------------
# 第 29 项：版本史与恢复
# ---------------------------------------------------------------------------


def _versions(e: Env, skill_id: str, user: dict) -> list[dict]:
    return e.ok("GET", f"/team/v1/skills/{skill_id}/versions", user)


def test_rename_file_keeps_content_and_makes_a_version() -> None:
    e = Env()
    s = e.skill(e.bob, "review", files=[{"path": "a.md", "content": "A"}, {"path": "b.md", "content": "B"}])
    base = f"/team/v1/skills/{s['id']}"
    a = next(f for f in s["files"] if f["path"] == "a.md")
    renamed = e.ok("PATCH", f"{base}/files/{a['id']}", e.carol, {"path": "docs/./c.md", "expected_version": 1})
    assert (renamed["id"], renamed["path"], renamed["version"]) == (a["id"], "docs/c.md", 2)
    assert sorted(f["path"] for f in e.ok("GET", f"{base}/files", e.alice)) == ["b.md", "docs/c.md"]
    assert e.ok("GET", f"{base}/files", e.alice)[1]["id"] == a["id"]
    # 换成同名不出新版本；撞上别的文件 409；SKILL.md 保留；旧版本号 409；不能管的人 403
    assert e.ok("PATCH", f"{base}/files/{a['id']}", e.bob, {"path": "docs/c.md"})["version"] == 2
    clash = e.req("PATCH", f"{base}/files/{a['id']}", e.bob, {"path": "b.md"})
    assert clash.status_code == 409 and clash.json()["code"] == "team_skill_file_exists"
    assert e.req("PATCH", f"{base}/files/{a['id']}", e.bob, {"path": "SKILL.md"}).status_code == 400
    assert e.req("PATCH", f"{base}/files/{a['id']}", e.bob, {"path": "x.md", "expected_version": 1}).status_code == 409
    assert e.req("PATCH", f"{base}/files/{a['id']}", e.h.add_user("dave"), {"path": "x.md"}).status_code in (403, 404)
    assert e.req("PATCH", f"{base}/files/nope", e.bob, {"path": "x.md"}).status_code == 404


def test_every_save_is_a_version_and_restore_makes_a_new_one() -> None:
    e = Env()
    s = e.skill(e.bob, "review", content="v1 body", files=[{"path": "a.md", "content": "A"}])
    assert s["version"] == 1
    base = f"/team/v1/skills/{s['id']}"
    assert e.ok("PUT", base, e.bob, {"content": "v2 body", "expected_version": 1})["version"] == 2
    f = e.ok("PUT", f"{base}/files", e.carol, {"path": "b.md", "content": "B"})  # admin 也能改
    assert f["version"] == 3
    assert e.ok("DELETE", f"{base}/files/{f['id']}?expected_version=3", e.bob)["version"] == 4
    assert e.ok("PUT", base, e.bob, {"content": "v2 body"})["version"] == 4  # 内容没变不出新版本

    listed = _versions(e, s["id"], e.alice)  # 能看 skill 的成员都能看历史
    assert [(v["version"], v["created_by_name"], v["restored_from_version"]) for v in listed] == [
        (4, "Bob", None), (3, "Carol", None), (2, "Bob", None), (1, "Bob", None)]
    assert (listed[0]["content_size"], listed[0]["file_count"], "content" in listed[0]) == (7, 1, False)
    v1 = e.ok("GET", f"{base}/versions/1", e.alice)
    assert (v1["content"], v1["files"], v1["name"]) == ("v1 body", [{"path": "a.md", "content": "A"}], "review")
    assert e.req("GET", f"{base}/versions/99", e.alice).status_code == 404
    assert e.req("GET", f"{base}/versions", e.h.add_user("dave")).status_code == 404

    # 带旧的 expected_version：别人刚改过，回 409 和当前版本号
    r = e.req("PUT", base, e.bob, {"content": "stale", "expected_version": 2})
    assert r.status_code == 409 and r.json()["code"] == "skill_version_conflict"
    assert r.json()["data"] == {"current_version": 4}
    assert e.req("PUT", f"{base}/files", e.bob, {"path": "c.md", "content": "C", "expected_version": 1}).status_code == 409

    alice_own = e.skill(e.alice, "alice-own")
    assert e.req("POST", f"/team/v1/skills/{alice_own['id']}/versions/1/restore", e.bob).status_code == 403
    restored = e.ok("POST", f"{base}/versions/1/restore", e.bob, {"expected_version": 4})
    assert (restored["version"], restored["content"], [x["path"] for x in restored["files"]]) == (5, "v1 body", ["a.md"])
    top = _versions(e, s["id"], e.bob)[0]
    assert (top["version"], top["restored_from_version"], top["created_by_name"]) == (5, 1, "Bob")
    assert e.events(e.alice, "skill:updated")[-1]["payload"]["skill"]["version"] == 5

    e.ok("DELETE", base, e.bob)
    with e.h.ctx.session() as session:
        assert session.query(tm.TeamSkillVersion).filter_by(skill_id=s["id"]).count() == 0


def test_tools_must_pass_expected_version() -> None:
    e = Env()
    emp = e.employee(e.bob, "Eve")
    token = e.token(emp["id"])
    made = e.tool(token, "skill_create", {"name": "ai-skill", "content": "one"}).json()["result"]
    assert made["version"] == 1
    r = e.tool(token, "skill_update", {"skill_id": "ai-skill", "content": "two"})
    assert r.status_code == 400 and r.json()["code"] == "INVALID_ARGS" and "expected_version" in r.text
    assert e.tool(token, "skill_files_upsert", {"skill_id": "ai-skill", "path": "a.md",
                                                "content": "A"}).status_code == 400
    e.ok("PUT", f"/team/v1/skills/{made['id']}", e.bob, {"content": "human"})  # 人先改了 → v2
    r = e.tool(token, "skill_update", {"skill_id": "ai-skill", "expected_version": 1, "content": "two"})
    assert r.status_code == 409 and r.json()["code"] == "skill_version_conflict"
    assert r.json()["data"] == {"current_version": 2}
    got = e.tool(token, "skill_get", {"skill_id": "ai-skill"}).json()["result"]
    assert got["version"] == 2
    assert e.tool(token, "skill_update", {"skill_id": "ai-skill", "expected_version": 2,
                                          "content": "two"}).json()["result"]["version"] == 3
    assert e.tool(token, "skill_files_upsert", {"skill_id": "ai-skill", "expected_version": 3, "path": "a.md",
                                                "content": "A"}).json()["result"]["version"] == 4
    listed = _versions(e, made["id"], e.alice)
    assert [(v["version"], v["created_by_type"], v["created_by_name"]) for v in listed] == [
        (4, "employee", "Eve"), (3, "employee", "Eve"), (2, "member", "Bob"), (1, "employee", "Eve")]
    assert listed[0]["run_id"] and listed[0]["run_id"] == listed[3]["run_id"]


def test_run_records_skill_versions_used() -> None:
    e = Env()
    emp = e.employee(e.bob, "Eve")
    s = e.skill(e.bob, "lint", content="x")
    e.ok("PUT", f"/team/v1/skills/{s['id']}", e.bob, {"content": "y"})
    e.ok("POST", f"/team/v1/employees/{emp['id']}/skills/add", e.bob, {"skill_ids": [s["id"]]})
    issue = e.ok("POST", f"/team/v1/spaces/{e.space}/issues", e.bob,
                 {"title": "T", "assignee_type": "employee", "assignee_id": emp["id"]})
    r = e.h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [], "wait_sec": 0}, headers=e.h.default_node["headers"])
    runs = [c["run"] for c in r.json()["result"]["commands"] if c["type"] == "run"]
    assert len(runs) == 1 and runs[0]["issue_id"] == issue["id"]
    assert [(x["skill_id"], x["version"]) for x in runs[0]["skills"]] == [(s["id"], 2)]
    run = e.ok("GET", f"/team/v1/runs/{runs[0]['run_id']}", e.bob)
    assert run["skill_versions"] == {s["id"]: 2}


def test_fetch_url_packs_skill_and_plugin_zip_without_storing(monkeypatch) -> None:
    """Solo「从 URL 导入」：控制面只下载、打包交回，不建团队空间 skill。"""
    import base64

    e = Env()
    web = FakeWeb({
        "https://api.github.com/repos/acme/kit/git/trees/main?recursive=1": GH_TREE,
        RAW + "skills/lint/SKILL.md": "Lint body",
        RAW + "skills/lint/rules/a.md": "rule",
        "https://api.github.com/repos/acme/plug": {"default_branch": "main"},
        "https://api.github.com/repos/acme/plug/git/trees/main?recursive=1": {"tree": [
            {"path": "plugins/fmt/.claude-plugin/plugin.json", "type": "blob", "size": 20},
            {"path": "plugins/fmt/.mcp.json", "type": "blob", "size": 2},
            {"path": "plugins/fmt/bin/tool", "type": "blob", "size": 3},
            {"path": "plugins/other/.codex-plugin/plugin.json", "type": "blob", "size": 2},
            {"path": "README.md", "type": "blob", "size": 3},
        ]},
        "https://raw.githubusercontent.com/acme/plug/main/plugins/fmt/.claude-plugin/plugin.json": '{"name": "fmt"}',
        "https://raw.githubusercontent.com/acme/plug/main/plugins/fmt/.mcp.json": "{}",
        "https://raw.githubusercontent.com/acme/plug/main/plugins/fmt/bin/tool": b"\x00\x01\x02",
    })
    monkeypatch.setattr(sk._Fetcher, "get", lambda self, url, limit=sk.MAX_FILE_BYTES: web(self, url, limit=limit))

    def unzip(result: dict) -> dict[str, bytes]:
        zf = zipfile.ZipFile(io.BytesIO(base64.b64decode(result["archive_base64"])))
        return {n: zf.read(n) for n in zf.namelist()}

    got = e.ok("POST", "/team/v1/skills/fetch-url", e.bob,
               {"url": "https://github.com/acme/kit/tree/main/skills/lint"})
    files = unzip(got)
    assert got["name"] == "lint" and sorted(files) == [".kwork-origin.json", "SKILL.md", "rules/a.md"]
    assert json.loads(files[".kwork-origin.json"])["source_url"] == "https://github.com/acme/kit/tree/main/skills/lint"
    assert files["SKILL.md"].decode().startswith("---\nname: lint\n")  # 补 frontmatter，Codex 才认
    assert e.ok("GET", f"/team/v1/spaces/{e.space}/skills", e.bob) == []  # 不落库

    # 插件：仓库根没有清单 → 按引擎找到唯一一个插件目录；点文件、二进制都带上
    got = e.ok("POST", "/team/v1/skills/fetch-url", e.bob,
               {"url": "github.com/acme/plug", "kind": "plugin", "agent": "claude-code"})
    files = unzip(got)
    assert got["name"] == "fmt" and sorted(files) == [".kwork-origin.json", ".claude-plugin/plugin.json", ".mcp.json",
                                                      "bin/tool"]
    assert json.loads(files[".kwork-origin.json"]) == {"type": "github", "source_url": "https://github.com/acme/plug",
                                                          "owner": "acme", "repo": "plug", "ref": "main",
                                                          "path": "plugins/fmt"}
    assert files["bin/tool"] == b"\x00\x01\x02"
    r = e.req("POST", "/team/v1/skills/fetch-url", e.bob,
              {"url": "github.com/acme/plug/tree/main/plugins/fmt", "kind": "plugin", "agent": "codex"})
    assert r.status_code == 400 and "0 plugins" in r.json()["error"]
    r = e.req("POST", "/team/v1/skills/fetch-url", e.bob,
              {"url": "https://skills.sh/a/b/c", "kind": "plugin", "agent": "codex"})
    assert r.json()["code"] == "team_skill_import_unsupported"
    assert e.h.client.post("/team/v1/skills/fetch-url", json={"url": "github.com/acme/plug"}).status_code == 401


def test_save_rereads_the_locked_row_so_a_stale_expected_version_conflicts() -> None:
    """请求手里的技能行是加锁前读的旧版本：保存前对行加锁重读，别人刚存的版本不会被当成没发生过。"""
    from awb_cp.team.core import ACTOR_MEMBER, TeamConflict

    e = Env()
    s = e.skill(e.bob, "review", content="v1")
    with e.h.ctx.session() as session:
        row = session.get(tm.TeamSkill, s["id"])
        assert row.version == 1
        e.ok("PUT", f"/team/v1/skills/{s['id']}", e.bob, {"content": "v2", "expected_version": 1})  # 另一个请求先存了
        with pytest.raises(TeamConflict) as err:
            sk.update_skill(session, row, {"content": "mine", "expected_version": 1}, actor_type=ACTOR_MEMBER,
                            actor_id=e.bob["id"])
        assert err.value.code == "skill_version_conflict"
        # 没带 expected_version 的保存排在它后面，版本接着往后数
        sk.update_skill(session, row, {"content": "later"}, actor_type=ACTOR_MEMBER, actor_id=e.bob["id"])
        assert (row.version, row.content) == (3, "later")


def test_bundle_file_cap_is_512_and_error_names_count_and_limit() -> None:
    """照 Multica #9823：支持文件上限 512；超限的报错写清个数和上限。"""
    from awb_cp.team.core import TeamError

    bundle = sk.Bundle(name="x", description="", content="---\nname: x\ndescription: d\n---\n")
    for i in range(sk.MAX_FILES):
        bundle.add(f"refs/{i}.md", "x")
    assert len(bundle.files) == 512
    with pytest.raises(TeamError) as err:
        bundle.add("refs/over.md", "x")
    assert err.value.status == 413 and err.value.code == "team_skill_too_large"
    assert err.value.message == ("import cap exceeded: import bundle would contain 513 files, "
                                 "exceeding the 512 file limit")


def test_ensure_frontmatter_fills_blank_or_non_string_description() -> None:
    """照 Multica #9346：description 缺失、为空、不是字符串都补；name 不是字符串换成 name；名字和描述合法的原样不动。"""
    assert sk.ensure_frontmatter("---\nname: a\ndescription: \"\"\n---\nbody", "team-x", "") == \
        "---\nname: a\ndescription: Instructions for the team-x skill.\n---\nbody"
    assert sk.parse_frontmatter(sk.ensure_frontmatter("---\nname: a\ndescription: 7\n---\nb", "team-x", "given")) == \
        ("a", "given")
    fixed = sk.ensure_frontmatter("---\nname: 42\ndescription: ok\nallowed-tools: Bash\n---\nbody", "team-x", "")
    assert sk.parse_frontmatter(fixed) == ("team-x", "ok") and "allowed-tools: Bash" in fixed and fixed.endswith("body")
    assert sk.parse_frontmatter(sk.ensure_frontmatter("---\nname: a\ndescription:\n---\nb", "team-x", "")) == \
        ("a", "Instructions for the team-x skill.")
    ok = "---\nname: mine\ndescription: d\n---\nbody"
    assert sk.ensure_frontmatter(ok, "team-x", "other") == ok


def test_import_route_takes_512_support_files_and_refuses_513() -> None:
    e = Env()

    def bundle(name: str, count: int) -> str:
        files = {f"{name}/SKILL.md": f"---\nname: {name}\ndescription: acc cap\n---\nbody"}
        files.update({f"{name}/refs/f{i}.md": f"file {i}" for i in range(count)})
        return e.upload(e.bob, _zip(files), f"{name}.skill")

    imported = e.ok("POST", f"/team/v1/spaces/{e.space}/skills/import", e.bob, {"blob_id": bundle("cap", 512)})
    assert len(imported["skill"]["files"]) == 512
    r = e.req("POST", f"/team/v1/spaces/{e.space}/skills/import", e.bob, {"blob_id": bundle("cap2", 513)})
    assert r.status_code == 413 and r.json()["code"] == "team_skill_too_large", r.text
    assert "513 files" in r.text and "512 file limit" in r.text


def test_file_path_rules_and_512_cap_on_single_file_upsert() -> None:
    """BEAT-19：``PUT .../files`` 新建文件数到 512 回 413；``..`` 与以 ``/`` 结尾的路径按 SK-10 拒（400）。"""
    e = Env()
    s = e.skill(e.alice)
    base = f"/team/v1/skills/{s['id']}/files"
    for bad in ("refs/../x.md", "refs/a.md/", "a/"):
        r = e.req("PUT", base, e.alice, {"path": bad, "content": "x"})
        assert r.status_code == 400 and r.json()["code"] == "team_skill_file_path_invalid", (bad, r.text)
    with e.h.ctx.session() as session:
        for i in range(sk.MAX_FILES):
            session.add(tm.TeamSkillFile(id=f"tskf_cap_{i}", skill_id=s["id"], path=f"refs/{i}.md", content="x",
                                         created_at="t", updated_at="t"))
    r = e.req("PUT", base, e.alice, {"path": "refs/new.md", "content": "x"})
    assert r.status_code == 413 and r.json()["code"] == "team_skill_too_large", r.text
    # 更新已有的文件不受上限影响
    assert e.ok("PUT", base, e.alice, {"path": "refs/3.md", "content": "y"})["content"] == "y"
