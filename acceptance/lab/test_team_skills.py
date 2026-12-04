"""Team · Skills：W-47 ~ W-49、W-1069（导入的支持文件上限）、W-1152（从自己的 Solo 复制）。只经控制面 /team/v1；节点上的结果 docker exec 进节点容器独立核对。

W-48、W-49、W-1152 要 docker exec，只在测试机上跑。
"""

from __future__ import annotations

import io
import shutil
import subprocess
import time
import zipfile
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest

from lab import ASSIGNED_ISSUE, CP_URL, TEAM_FAKE_PRELUDE, Cp, Node, Resp, acc_name, delete_operator, fake, http
from test_team_employees import lab_model

ENGINES = ["claude", "codex"]
RUN_TIMEOUT = 480
TERMINAL = ("completed", "failed", "cancelled")


def team(method: str, path: str, node: Node, body: Any = None) -> Resp:
    return http(method, f"{CP_URL}/team/v1{path}", json_body=body, token=node.token, timeout=120)


def must(r: Resp, what: str) -> Any:
    assert r.ok, f"{what}失败: {r.status} {r.body!r:.400}"
    return r.result


def operators(cp: Cp) -> list[dict[str, Any]]:
    res = cp.must("admin_operator_list")
    return res.get("operators", []) if isinstance(res, dict) else res


@contextmanager
def space(cp: Cp, owner: Node) -> Iterator[tuple[str, list[dict[str, Any]]]]:
    """建团队空间；用例往列表里记下建的数字员工，收尾删空间（skill 随空间删）、删它们的 AI 账号。"""
    slug = acc_name("skills")
    sid = must(team("POST", "/spaces", owner, {"name": slug, "slug": slug}), "建团队空间")["id"]
    made: list[dict[str, Any]] = []
    try:
        yield sid, made
    finally:
        must(team("DELETE", f"/spaces/{sid}", owner), "删团队空间")
        for emp in made:
            delete_operator(cp, emp["username"])


def new_employee(owner: Node, sid: str, made: list[dict[str, Any]], engine: str = "claude") -> dict[str, Any]:
    emp = must(team("POST", f"/spaces/{sid}/employees", owner,
                    {"name": acc_name("emp"), "engine": engine, "access": "space",
                     "model": lab_model(owner, sid, engine)}), "建数字员工")
    made.append(emp)
    return emp


def add_member(owner: Node, sid: str, user_id: str, role: str = "member") -> None:
    must(team("POST", f"/spaces/{sid}/members", owner, {"user_id": user_id, "role": role}), "加成员")


def upload(node: Node, sid: str, data: bytes, filename: str) -> str:
    r = http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=data, token=node.token,
             headers={"X-Filename": filename, "Content-Type": "application/zip"})
    return must(r, "上传")["id"]


def skill_zip(name: str, description: str, body: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"{name}/SKILL.md", f"---\nname: {name}\ndescription: {description}\n---\n{body}")
        zf.writestr(f"{name}/scripts/run.sh", "echo acc")
        zf.writestr(f"{name}/logo.png", b"\x89PNG\r\n")
        zf.writestr(f"__MACOSX/{name}/._run.sh", "junk")
    return buf.getvalue()


def need_docker() -> None:
    if shutil.which("docker") is None:
        pytest.skip("需要 docker exec 进节点容器核对，只在测试机上跑")


def on_node(node_id: str, script: str, user: str = "root") -> str:
    container = f"kwork-{node_id.replace('_', '-')}"
    p = subprocess.run(["docker", "exec", "-u", user, container, "sh", "-c", script],
                       capture_output=True, text=True, timeout=60)
    return (p.stdout + p.stderr).strip()


def employee_node(cp: Cp, emp: dict[str, Any]) -> str:
    return str(next(u["home_node_id"] for u in operators(cp) if u["id"] == emp["id"]))


def wait_owner(node_id: str, path: str, timeout: float = 60) -> str:
    deadline, last = time.time() + timeout, ""
    while time.time() < deadline:
        last = on_node(node_id, f"stat -c %U {path} 2>/dev/null || echo missing")
        if last not in ("missing", "root", ""):
            return last
        time.sleep(2)
    raise AssertionError(f"{path} 在 {timeout:.0f}s 内没有归给数字员工: {last}")


@pytest.mark.case("W-47")
def test_create_import_conflicts_and_permissions(cp: Cp, me: Node, tmp_account) -> None:
    creator_acct, admin_acct, outsider_acct = tmp_account(), tmp_account(), tmp_account()
    creator, admin, outsider = creator_acct.login(), admin_acct.login(), outsider_acct.login()
    name = acc_name("skill")
    with space(cp, me) as (sid, made):
        add_member(me, sid, creator_acct.user_id)
        add_member(me, sid, admin_acct.user_id, "admin")
        manual = must(team("POST", f"/spaces/{sid}/skills", creator, {
            "name": acc_name("manual"), "description": "acc manual", "content": "# Manual",
            "files": [{"path": "refs/a.md", "content": "A"}]}), "手动建")
        imported = must(team("POST", f"/spaces/{sid}/skills/import", creator,
                             {"blob_id": upload(creator, sid, skill_zip(name, "acc v1", "v1"), f"{name}.skill")}),
                        "导入 .skill")["skill"]
        assert (imported["name"], imported["description"]) == (name, "acc v1")
        assert [f["path"] for f in imported["files"]] == ["scripts/run.sh"]
        listed = {s["name"] for s in must(team("GET", f"/spaces/{sid}/skills", me), "列表")}
        assert {manual["name"], name} <= listed

        emp = new_employee(me, sid, made)
        must(team("POST", f"/employees/{emp['id']}/skills/add", me, {"skill_ids": [imported["id"]]}), "挂载")
        v2 = skill_zip(name, "acc v2", "v2")
        path = f"/spaces/{sid}/skills/import"
        r = team("POST", path, creator, {"blob_id": upload(creator, sid, v2, "v2.skill")})
        assert (r.status, r.code) == (409, "team_skill_name_taken")
        skipped = must(team("POST", path, creator, {"blob_id": upload(creator, sid, v2, "v2.skill"),
                                                    "on_conflict": "skip"}), "跳过")
        assert skipped["status"] == "skipped"
        renamed = must(team("POST", path, creator, {"blob_id": upload(creator, sid, v2, "v2.skill"),
                                                    "on_conflict": "rename"}), "另存")
        assert renamed["skill"]["name"] == f"{name}-2"
        r = team("POST", path, me, {"blob_id": upload(me, sid, v2, "v2.skill"), "on_conflict": "overwrite"})
        assert (r.status, r.code) == (403, "team_skill_overwrite_forbidden")
        over = must(team("POST", path, creator, {"blob_id": upload(creator, sid, v2, "v2.skill"),
                                                 "on_conflict": "overwrite"}), "创建者覆盖")
        assert (over["status"], over["skill"]["id"], over["skill"]["description"]) == ("updated", imported["id"],
                                                                                       "acc v2")
        assert over["skill"]["content"].endswith("v2")
        assert [e["id"] for e in over["skill"]["employees"]] == [emp["id"]]

        assert team("PUT", f"/skills/{manual['id']}", me, {"content": "owner edit"}).ok  # owner 也是 admin
        r = team("PUT", f"/skills/{imported['id']}", admin, {"description": "admin edit"})
        assert r.ok and r.result["description"] == "admin edit"
        member_acct = tmp_account()
        member = member_acct.login()
        add_member(me, sid, member_acct.user_id)
        assert team("PUT", f"/skills/{manual['id']}", member, {"content": "x"}).status == 403
        assert team("DELETE", f"/skills/{manual['id']}", member).status == 403
        assert team("GET", f"/skills/{manual['id']}", outsider).status == 404
        assert team("GET", f"/spaces/{sid}/skills", outsider).status == 404


@pytest.mark.case("W-48")
def test_copy_skill_from_employee_workspace(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    owner_acct = tmp_account()
    owner = owner_acct.login()
    local = acc_name("local")
    with space(cp, me) as (sid, made):
        add_member(me, sid, owner_acct.user_id)
        emp = new_employee(owner, sid, made)
        node_id = employee_node(cp, emp)
        home = f"/data/operators/{emp['username']}/home"
        linux_user = wait_owner(node_id, home)
        base = f"{home}/.agents/skills"
        out = on_node(node_id, (
            f"mkdir -p {base}/{local}/refs {base}/team-acc-hidden && "
            f"printf -- '---\\nname: {local}\\ndescription: acc local\\n---\\nlocal body' > {base}/{local}/SKILL.md && "
            f"printf 'ref' > {base}/{local}/refs/r.md && printf 'x' > {base}/team-acc-hidden/SKILL.md && echo done"),
            user=linux_user)
        assert out.endswith("done"), out
        listed = must(team("GET", f"/employees/{emp['id']}/local-skills", owner), "列工位 skill")
        names = [s["name"] for s in listed]
        assert local in names and "team-acc-hidden" not in names, names
        item = next(s for s in listed if s["name"] == local)
        body = {"employee_id": emp["id"], "path": item["path"]}
        r = team("POST", f"/spaces/{sid}/skills/import-local", me, body)
        assert (r.status, r.code) == (403, "team_skill_local_forbidden")
        copied = must(team("POST", f"/spaces/{sid}/skills/import-local", owner, body), "复制")["skill"]
        assert (copied["name"], copied["description"]) == (local, "acc local")
        assert copied["content"] == f"---\nname: {local}\ndescription: acc local\n---\nlocal body"
        assert [(f["path"], f["content"]) for f in copied["files"]] == [("refs/r.md", "ref")]
        assert copied["origin"]["type"] == "runtime_local" and copied["origin"]["employee_id"] == emp["id"]


@pytest.mark.case("W-1166")
def test_copy_skill_from_my_solo(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    acct = tmp_account()
    user = acct.login()
    local = acc_name("solo")
    with space(cp, me) as (sid, _made):
        add_member(me, sid, acct.user_id)
        home = f"/data/operators/{acct.username}/home"
        linux_user = wait_owner(acct.node_id, home)
        base = f"{home}/.agents/skills"
        out = on_node(acct.node_id, (
            f"mkdir -p {base}/{local}/refs {base}/team-acc-hidden && "
            f"printf -- '---\\nname: {local}\\ndescription: acc solo\\n---\\nsolo body' > {base}/{local}/SKILL.md && "
            f"printf 'ref' > {base}/{local}/refs/r.md && printf 'x' > {base}/team-acc-hidden/SKILL.md && echo done"),
            user=linux_user)
        assert out.endswith("done"), out
        listed = must(team("GET", "/me/local-skills", user), "列自己 Solo 的 skill")
        names = [s["name"] for s in listed]
        assert local in names and "team-acc-hidden" not in names, names
        item = next(s for s in listed if s["name"] == local)
        path = f"/spaces/{sid}/skills/import-local"
        r = team("POST", path, user, {"path": item["path"]})
        assert (r.status, r.code) == (400, "team_skill_invalid")
        copied = must(team("POST", path, user, {"mine": True, "path": item["path"]}), "复制")["skill"]
        assert (copied["name"], copied["description"]) == (local, "acc solo")
        assert copied["content"] == f"---\nname: {local}\ndescription: acc solo\n---\nsolo body"
        assert [(f["path"], f["content"]) for f in copied["files"]] == [("refs/r.md", "ref")]
        assert copied["origin"] == {"type": "solo", "provider": "agents", "source_path": item["path"]}
        # 只读自己的 HOME：空间 owner 拿同一路径复制，读的是 owner 自己的 HOME，没有这个 skill
        assert team("POST", path, me, {"mine": True, "path": item["path"]}).status >= 400


def new_issue(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": acc_name("issue"), **body}), "建任务")


def wait_run(node: Node, issue_id: str, timeout: float = RUN_TIMEOUT) -> dict[str, Any]:
    deadline, seen = time.time() + timeout, []
    while time.time() < deadline:
        seen = must(team("GET", f"/issues/{issue_id}/runs", node), "列运行")
        if seen and seen[0]["status"] in TERMINAL:
            return seen[0]
        time.sleep(3)
    raise AssertionError(f"运行 {timeout:.0f}s 内没结束: {seen[:1]!r:.400}")


@pytest.mark.case("W-49")
@pytest.mark.parametrize("engine", ENGINES)
def test_attached_skills_land_in_the_workspace(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w49")
    on_name, off_name = acc_name("on"), acc_name("off")
    with space(cp, me) as (sid, made):
        # 员工自己建（new_employee 不收指令），挂开场脚本让它先读任务
        emp = must(team("POST", f"/spaces/{sid}/employees", me, {
            "name": acc_name("emp"), "engine": engine, "access": "space", "model": lab_model(me, sid, engine),
            "instructions": TEAM_FAKE_PRELUDE}), "建数字员工")
        made.append(emp)
        node_id = employee_node(cp, emp)
        on = must(team("POST", f"/spaces/{sid}/skills", me, {
            "name": on_name, "description": "acc codeword holder",
            "content": f"# Codeword\n\nThe codeword is `{secret}`."}), "建 skill")
        off = must(team("POST", f"/spaces/{sid}/skills", me, {"name": off_name, "content": "disabled"}), "建 skill")
        base = f"/employees/{emp['id']}/skills"
        must(team("POST", f"{base}/add", me, {"skill_ids": [on["id"], off["id"]]}), "挂载")
        must(team("PUT", f"{base}/{off['id']}/enabled", me, {"enabled": False}), "停用")
        # 读挂上的 skill 文件，把里面的暗号（recall 取自 cat 的输出）发成评论
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"bash": f"cat ~/.agents/skills/team-{on_name}/SKILL.md"},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE,
                                                   "content": "{{recall:(acc-w49-[0-9a-f]+)}}"}},
            {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        said = [c for c in must(team("GET", f"/issues/{issue['id']}/comments", me), "列评论")
                if c["author_id"] == emp["id"] and secret in c["content"]]
        assert said, "它没读到挂载的 skill"

        home = f"/data/operators/{emp['username']}/home"
        skill_md = f"{home}/.agents/skills/team-{on_name}/SKILL.md"
        linux_user = on_node(node_id, f"stat -c %U {home}")
        assert on_node(node_id, f"stat -c %U {skill_md}") == linux_user
        head = on_node(node_id, f"head -4 {skill_md}", user=linux_user)
        assert f"name: team-{on_name}" in head and "description:" in head, head
        assert on_node(node_id, f"readlink {home}/.claude/skills/team-{on_name}").endswith(f"team-{on_name}")
        assert on_node(node_id, f"ls {home}/.agents/skills/team-{off_name} 2>/dev/null || echo missing") == "missing"

        must(team("DELETE", f"{base}/{on['id']}", me), "卸载")
        issue2 = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"],
                           description="Reply with a short comment `ok`. Do nothing else.")
        assert wait_run(me, issue2["id"])["status"] == "completed"
        assert on_node(node_id, f"ls {skill_md} 2>/dev/null || echo missing") == "missing"
