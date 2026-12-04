"""Team · Skill 版本史（ADR-0026 第 29 项）：W-135 ~ W-137。只经控制面 /team/v1。

W-136 要 docker exec 进节点容器取运行令牌、从节点回环调工具，只在测试机上跑；W-136、W-137 让员工真跑运行（模型回话是假的），[双]。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import HAND_IN, Cp, Node, acc_name, fake
from test_team_tools import (
    ENGINES,
    must,
    need_docker,
    new_issue,
    run_token,
    team,
    team_space,
    tool_via_node,
    wait_run,
)


def new_skill(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/skills", node, {"name": acc_name("skill"), **body}), "建 skill")


def versions(node: Node, skill_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/skills/{skill_id}/versions", node), "列历史版本")


@pytest.mark.case("W-135")
def test_saves_are_versions_and_restore_makes_a_new_one(cp: Cp, me: Node) -> None:
    slug = acc_name("skillver")
    sid = must(team("POST", "/spaces", me, {"name": slug, "slug": slug}), "建团队空间")["id"]
    try:
        skill = new_skill(me, sid, content="# acc v1", files=[{"path": "refs/a.md", "content": "acc A"}])
        assert skill["version"] == 1
        base = f"/skills/{skill['id']}"
        must(team("PUT", base, me, {"content": "# acc v2", "expected_version": 1}), "改 SKILL.md")
        added = must(team("PUT", f"{base}/files", me, {"path": "refs/b.md", "content": "acc B", "expected_version": 2}),
                     "加支持文件")
        assert added["version"] == 3
        assert must(team("GET", base, me), "读 skill")["version"] == 3

        listed = versions(me, skill["id"])
        assert [v["version"] for v in listed] == [3, 2, 1], f"{listed!r:.400}"
        assert all(v["created_by_type"] == "member" and v["created_by_name"] for v in listed), f"{listed!r:.400}"
        v1 = must(team("GET", f"{base}/versions/1", me), "读第 1 版")
        assert (v1["content"], v1["files"]) == ("# acc v1", [{"path": "refs/a.md", "content": "acc A"}])

        stale = team("PUT", base, me, {"content": "# acc stale", "expected_version": 2})
        assert stale.status == 409 and stale.body.get("code") == "skill_version_conflict", f"{stale.status} {stale.body!r:.300}"
        assert stale.body.get("data") == {"current_version": 3}
        assert must(team("GET", base, me), "读 skill")["content"] == "# acc v2"

        restored = must(team("POST", f"{base}/versions/1/restore", me, {"expected_version": 3}), "恢复第 1 版")
        assert restored["version"] == 4
        assert (restored["content"], [(f["path"], f["content"]) for f in restored["files"]]) == (
            "# acc v1", [("refs/a.md", "acc A")])
        listed = versions(me, skill["id"])
        assert [(v["version"], v["restored_from_version"]) for v in listed] == [(4, 1), (3, None), (2, None), (1, None)]
    finally:
        must(team("DELETE", f"/spaces/{sid}", me), "删团队空间")


@pytest.mark.case("W-136")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_tool_must_pass_expected_version(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with team_space(cp, me, engine, fake=True) as (sid, emp):
        skill = new_skill(me, sid, content="# acc")
        # 回话前拖 60 秒占住运行，测试期间从节点回环调 skill_update
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"],
                          description=fake(dict(HAND_IN, sleep=60), {"text": "stopped"}))
        token = run_token(node_id, emp["username"])
        status, body = tool_via_node(node_id, token, "skill_update", {"skill_id": skill["id"], "content": "# acc x"})
        assert status == 400 and "expected_version" in str(body), f"不带 expected_version 没被拒: {status} {body!r:.300}"
        must(team("PUT", f"/skills/{skill['id']}", me, {"content": "# acc human"}), "人先改一次")
        status, body = tool_via_node(node_id, token, "skill_update",
                                     {"skill_id": skill["id"], "expected_version": 1, "content": "# acc x"})
        assert status == 409 and body.get("code") == "skill_version_conflict", f"{status} {body!r:.300}"
        assert body.get("data") == {"current_version": 2}
        status, body = tool_via_node(node_id, token, "skill_update",
                                     {"skill_id": skill["id"], "expected_version": 2, "content": "# acc by employee"})
        assert status == 200 and body["result"]["version"] == 3, f"{status} {body!r:.300}"
        run = wait_run(me, issue["id"])
        top = versions(me, skill["id"])[0]
        assert (top["version"], top["created_by_type"], top["created_by_id"], top["created_by_name"]) == (
            3, "employee", emp["id"], emp["name"]), f"{top!r:.300}"
        assert top["run_id"] == run["id"]


@pytest.mark.case("W-137")
@pytest.mark.parametrize("engine", ENGINES)
def test_run_records_skill_versions_used(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine, fake=True) as (sid, emp):
        skill = new_skill(me, sid, content="# acc v1")
        must(team("PUT", f"/skills/{skill['id']}", me, {"content": "# acc v2"}), "改 skill")
        must(team("POST", f"/employees/{emp['id']}/skills/add", me, {"skill_ids": [skill["id"]]}), "挂 skill")
        task = fake({"text": "OK"})
        first = wait_run(me, new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"],
                                       description=task)["id"])
        assert first["status"] == "completed", f"运行没成功: {first!r:.400}"
        assert must(team("GET", f"/runs/{first['id']}", me), "读运行")["skill_versions"] == {skill["id"]: 2}

        must(team("PUT", f"/skills/{skill['id']}", me, {"content": "# acc v3"}), "再改 skill")
        second = wait_run(me, new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"],
                                        description=task)["id"])
        assert must(team("GET", f"/runs/{second['id']}", me), "读运行")["skill_versions"] == {skill["id"]: 3}
        assert must(team("GET", f"/runs/{first['id']}", me), "读运行")["skill_versions"] == {skill["id"]: 2}
