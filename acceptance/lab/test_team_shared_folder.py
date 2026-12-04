"""Team · 项目共享文件夹（ADR-0038）：
快档 W-1147（成员经接口管理共享文件夹：上传、列表、改名、删除后从最近删除找回、历史版本、整个文件夹打 zip；一个项目只能一个）；
[双]（Claude、Codex 各跑）W-1148（两名数字员工先后在同一个共享文件夹上干活：前一个写的文件后一个读得到、改了，
共享文件夹里留下后一个的版本和它的署名；运行记录写着同步结果）。

只经控制面 /team/v1 对外接口。老的空目录 / 上传资源转成共享文件夹（W-1149）造不出来（接口已不收这两种来源），见清单。
"""

from __future__ import annotations

import io
import os
import zipfile
from urllib.parse import quote

import pytest

from lab import CP_URL, HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake, http
from test_team_employees import new_employee, space_with_employees
from test_team_tools import ENGINES, must, new_issue, team, wait_run


def files_url(rid: str, tail: str = "") -> str:
    return f"{CP_URL}/team/v1/project-resources/{rid}/files{tail}"


def put(node: Node, rid: str, path: str, data: bytes) -> dict:
    r = http("PUT", files_url(rid, f"/content?path={quote(path)}"), data=data, token=node.token,
             headers={"Content-Type": "application/octet-stream"})
    return must(r, f"上传 {path}")


def get(node: Node, rid: str, tail: str) -> bytes:
    r = http("GET", files_url(rid, tail), token=node.token)
    assert r.status == 200, f"下载失败: {r.status} {r.body!r:.300}"
    return r.body if isinstance(r.body, bytes) else str(r.body).encode()


def entries(node: Node, rid: str, path: str = "") -> list[dict]:
    return must(team("GET", f"/project-resources/{rid}/files?path={quote(path)}", node), "列文件")["entries"]


def shared_project(node: Node, sid: str) -> tuple[str, str]:
    project = must(team("POST", f"/spaces/{sid}/projects", node, {"title": acc_name("proj")}), "建项目")["id"]
    res = must(team("POST", f"/projects/{project}/resources", node, {"kind": "awb", "ref": {"source": "shared"}}), "加共享文件夹")
    assert res["ref"] == {"source": "shared"}, res["ref"]
    return project, res["id"]


@pytest.mark.case("W-1147")
def test_members_manage_the_shared_folder(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, _made):
        project, rid = shared_project(me, sid)
        dup = team("POST", f"/projects/{project}/resources", me, {"kind": "awb", "ref": {"source": "shared"}})
        assert (dup.status, dup.code) == (409, "team_resource_duplicate"), dup.body
        put(me, rid, "报价/2026/q1.txt", b"v1 acc\n")
        put(me, rid, "报价/2026/q1.txt", b"v2 acc\n")
        put(me, rid, "readme.md", b"# acc readme\n")
        top = entries(me, rid)
        assert [(e["name"], e["kind"]) for e in top] == [("报价", "dir"), ("readme.md", "file")], top
        assert top[1]["updated_by_type"] == "member"
        assert get(me, rid, f"/content?path={quote('报价/2026/q1.txt')}") == b"v2 acc\n"
        hist = must(team("GET", f"/project-resources/{rid}/files/history?path={quote('报价/2026/q1.txt')}", me), "看历史")
        assert [h["action"] for h in hist] == ["update", "create"], hist
        assert get(me, rid, f"/content?version_id={hist[1]['id']}") == b"v1 acc\n"
        names = zipfile.ZipFile(io.BytesIO(get(me, rid, f"/archive?path={quote('报价')}"))).namelist()
        assert names == ["2026/q1.txt"], names
        must(team("POST", f"/project-resources/{rid}/files/move", me, {"from": "报价", "to": "归档/报价"}), "改名")
        assert [e["name"] for e in entries(me, rid, "归档/报价/2026")] == ["q1.txt"]
        must(team("DELETE", f"/project-resources/{rid}/files?path=readme.md", me), "删除")
        gone = must(team("GET", f"/project-resources/{rid}/files/deleted", me), "最近删除")
        assert [g["path"] for g in gone] == ["readme.md"], gone
        must(team("POST", f"/project-resources/{rid}/files/restore", me, {"version_id": gone[0]["id"]}), "恢复")
        assert get(me, rid, "/content?path=readme.md") == b"# acc readme\n"
        big = os.urandom(9 * 1024 * 1024)  # 比控制面 JSON 请求体上限（8 MiB）大
        put(me, rid, "大附件.pptx", big)
        assert get(me, rid, f"/content?path={quote('大附件.pptx')}") == big


@pytest.mark.case("W-1148")
@pytest.mark.parametrize("engine", ENGINES)
def test_two_employees_share_the_files_of_a_project(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w1148")
    with space_with_employees(cp, me) as (sid, made):
        first = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        second = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        project, rid = shared_project(me, sid)
        put(me, rid, "brief.txt", f"code word: {secret}\n".encode())
        # 第一个员工直接写暗号（不靠模型读 brief），第二个员工在同一文件后面追加一行
        one = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=first["id"],
                        description=fake({"bash": f"mkdir -p notes && printf '%s\\n' {secret} > notes/answer.txt"},
                                         HAND_IN, {"text": "done"}))
        run1 = wait_run(me, one["id"])
        assert run1["status"] == "completed", f"第一个员工没跑完: {run1.get('failure_reason')} {run1.get('error')!r:.300}"
        detail = must(team("GET", f"/runs/{run1['id']}", me), "取运行")
        assert detail["sync"] and detail["sync"]["ok"] and detail["sync"]["applied"] >= 1, detail.get("sync")
        answer = get(me, rid, f"/content?path={quote('notes/answer.txt')}").decode().strip()
        assert answer == secret, answer
        row = next(e for e in entries(me, rid, "notes") if e["name"] == "answer.txt")
        assert (row["updated_by_type"], row["updated_by_id"], row["issue_id"]) == ("employee", first["id"], one["id"]), row

        two = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=second["id"],
                        description=fake({"bash": "echo checked >> notes/answer.txt"}, HAND_IN, {"text": "done"}))
        run2 = wait_run(me, two["id"])
        assert run2["status"] == "completed", f"第二个员工没跑完: {run2.get('failure_reason')} {run2.get('error')!r:.300}"
        lines = get(me, rid, f"/content?path={quote('notes/answer.txt')}").decode().strip().splitlines()
        assert lines == [secret, "checked"], lines
        row = next(e for e in entries(me, rid, "notes") if e["name"] == "answer.txt")
        assert row["updated_by_id"] == second["id"], row
