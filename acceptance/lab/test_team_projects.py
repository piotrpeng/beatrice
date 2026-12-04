"""Team · 项目与资源：W-10 ~ W-13。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

import secrets
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Iterator
from urllib.parse import urlencode

import pytest

from lab import CP_URL, SSHD_CONTAINER, Node, Resp, acc_name, http, target_sh


def team(node: Node, method: str, path: str, body: Any = None, **kw: Any) -> Resp:
    return http(method, f"{CP_URL}/team/v1{path}", json_body=body, token=node.token, **kw)


def must(node: Node, method: str, path: str, body: Any = None, **kw: Any) -> Any:
    r = team(node, method, path, body, **kw)
    assert r.ok, f"{method} {path} 失败: {r.status} {r.body!r:.500}"
    return r.result


def _new_space(me: Node) -> str:
    slug = acc_name("space")
    return must(me, "POST", "/spaces", {"name": slug, "slug": slug})["id"]


def _drop_space(me: Node, space_id: str) -> None:
    r = team(me, "DELETE", f"/spaces/{space_id}")
    assert r.ok, f"清理团队空间失败: {r.status} {r.body!r:.300}"


@pytest.fixture
def space(me: Node) -> Iterator[str]:
    space_id = _new_space(me)
    yield space_id
    _drop_space(me, space_id)


@pytest.fixture
def project(me: Node, space: str) -> str:
    return must(me, "POST", f"/spaces/{space}/projects", {"title": acc_name("proj")})["id"]


@pytest.mark.case("W-10")
def test_project_fields_roundtrip_and_hidden_from_outsiders(me: Node, space: str, tmp_account) -> None:
    lead = must(me, "GET", f"/spaces/{space}/members")[0]["user_id"]  # 建空间的人，唯一成员
    fields = {
        "title": acc_name("proj"), "icon": "🚀", "description": "目标与约定", "status": "in_progress",
        "priority": "high", "lead_type": "member", "lead_id": lead, "start_date": "2026-10-01", "due_date": "2026-12-31",
    }
    created = must(me, "POST", f"/spaces/{space}/projects", fields)
    for key, value in fields.items():
        assert created[key] == value, key
    assert (created["issue_count"], created["done_count"]) == (0, 0)
    listed = {p["id"]: p for p in must(me, "GET", f"/spaces/{space}/projects")}
    assert {k: listed[created["id"]][k] for k in fields} == fields
    assert {k: must(me, "GET", f"/projects/{created['id']}")[k] for k in fields} == fields

    must(me, "PATCH", f"/projects/{created['id']}", {"status": "paused", "due_date": None})
    got = must(me, "GET", f"/projects/{created['id']}")
    assert got["status"] == "paused" and got["due_date"] is None and got["title"] == fields["title"]

    outsider = tmp_account().login()
    assert team(outsider, "GET", f"/projects/{created['id']}").status == 404
    assert team(outsider, "GET", f"/spaces/{space}/projects").status == 404
    assert team(outsider, "PATCH", f"/projects/{created['id']}", {"title": "hacked"}).status == 404
    assert must(me, "GET", f"/projects/{created['id']}")["title"] == fields["title"]


def _upload(me: Node, space_id: str, name: str) -> str:
    blob = b"PK\x05\x06" + b"\0" * 18  # 空 zip
    r = http("POST", f"{CP_URL}/team/v1/spaces/{space_id}/blobs", data=blob, token=me.token,
             headers={"X-Filename": name, "Content-Type": "application/zip"})
    assert r.ok, f"上传失败: {r.status} {r.body!r:.300}"
    return r.result["id"]


@pytest.mark.case("W-11")
def test_awb_resources_are_git_repositories_and_rejections(me: Node, space: str, project: str) -> None:
    path = f"/projects/{project}/resources"
    blob = _upload(me, space, f"{acc_name('zip')}.zip")
    added = [must(me, "POST", path, {"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.example/acc/app.git",
                                                              "ref": "main"}})]
    assert added[0]["ref"]["source"] == "git"
    # 每名员工各一份的目录不再能新加（用共享文件夹）；没连 GitLab、没设组时不能新建仓库
    for body, code in (({"kind": "awb", "ref": {"source": "upload", "blob_id": blob}}, "team_invalid"),
                       ({"kind": "awb", "ref": {"source": "empty"}}, "team_invalid"),
                       ({"kind": "awb", "ref": {"source": "new", "name": acc_name("repo")}}, "team_gitlab_repo_not_configured")):
        r = team(me, "POST", path, body)
        assert (r.status, r.code) == (400, code), f"应被拒: {body} → {r.status} {r.body!r:.200}"
    assert [r["id"] for r in must(me, "GET", path)] == [r["id"] for r in added]
    assert must(me, "GET", f"/projects/{project}")["resource_count"] == 1

    for body in (
        {"kind": "awb", "ref": {"source": "git", "git_url": "not a url"}},
        {"kind": "awb", "ref": {"source": "git", "git_url": "https://u:secret@gitlab.example/acc/app.git"}},
    ):
        r = team(me, "POST", path, body)
        assert r.status == 400, f"应被拒: {body} → {r.status} {r.body!r:.200}"
    dup = team(me, "POST", path, {"kind": "awb", "ref": {"source": "git", "git_url": "https://gitlab.example/acc/app.git",
                                                         "ref": "main"}})
    assert dup.status == 409, f"重复挂同一资源应被拒: {dup.status}"
    assert [r["id"] for r in must(me, "GET", path)] == [r["id"] for r in added]


@pytest.mark.case("W-12")
def test_ssh_machine_lifecycle(me: Node, space: str, project: str, tmp_account) -> None:
    from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER

    path = f"/projects/{project}/resources"
    machine = {"kind": "ssh", "ref": {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password",
                                      "dir": "/tmp/acc-proj"}, "secret": TARGET_PASSWORD}
    wrong = team(me, "POST", path, {**machine, "secret": "definitely-wrong-password"})
    assert wrong.status == 400 and wrong.body.get("code") == "team_ssh_login_failed", wrong.body
    assert must(me, "GET", path) == []
    bad = team(me, "POST", path, {**machine, "ref": {**machine["ref"], "dir": "relative/dir"}})
    assert bad.status == 400, bad.body

    res = must(me, "POST", path, machine)
    assert res["ref"]["host_id"] == f"{TARGET_USER}@{TARGET_HOST}" and res["has_secret"] is True
    listed = must(me, "GET", path)
    assert [r["id"] for r in listed] == [res["id"]]
    assert TARGET_PASSWORD not in str(listed), "列表里带出了密码"
    dup = team(me, "POST", path, {**machine, "ref": {**machine["ref"], "dir": "/tmp/acc-other"}})
    assert dup.status == 409, dup.body

    acct = tmp_account()
    member = acct.login()
    must(me, "POST", f"/spaces/{space}/members", {"user_id": acct.user_id, "role": "member"})
    refused = team(member, "POST", path, {**machine, "ref": {**machine["ref"], "user": "acc-nobody"}})
    assert refused.status == 403 and refused.body.get("code") == "team_ssh_machine_forbidden", refused.body

    moved = must(me, "PATCH", f"/project-resources/{res['id']}", {"ref": {**machine["ref"], "dir": "/tmp/acc-other"}})
    assert moved["ref"]["dir"] == "/tmp/acc-other" and moved["has_secret"] is True
    assert must(me, "GET", path)[0]["ref"]["dir"] == "/tmp/acc-other"
    must(me, "DELETE", f"/project-resources/{res['id']}")
    assert must(me, "GET", path) == []


@pytest.mark.case("W-1186")
def test_browse_project_ssh_machine(me: Node, space: str, project: str, tmp_account) -> None:
    from test_team_employees import TARGET_HOST

    folder = acc_name("ssh-browse")
    remote_user = acc_name("ssh-user")
    password = secrets.token_hex(16)
    remote_home = f"/home/{remote_user}"
    root = f"{remote_home}/{folder}"
    filename = "报告.bin"

    def target(script: str, user: str = remote_user) -> None:
        status, output = target_sh(script, user=user)
        assert status == 0, output

    def logins_since(since: str) -> int:
        logs = subprocess.run(["docker", "logs", "--since", since, SSHD_CONTAINER], check=True,
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT).stdout
        return logs.count(f"Accepted password for {remote_user} ")

    def cut_connections() -> None:
        target(
            f"""ps -eo pid=,args= | awk '$2=="sshd:" && ($3=="{remote_user}" || $3=="{remote_user}@notty") {{print $1}}' | xargs -r kill""",
            user="root",
        )

    target(f"useradd -m -s /bin/sh '{remote_user}'", user="root")
    try:
        target(f"printf '%s\\n' '{remote_user}:{password}' | chpasswd", user="root")
        target(f"mkdir -p '{root}/验收' && printf '\\000test' > '{root}/验收/{filename}'")
        ref = {"host": TARGET_HOST, "port": 22, "user": remote_user, "auth": "password", "dir": root}
        machine = must(me, "POST", f"/projects/{project}/resources",
                       {"kind": "ssh", "ref": ref, "secret": password})
        resource = f"/project-resources/{machine['id']}"
        tree = f"{resource}/ssh/tree?path="
        nested = f"{resource}/ssh/tree?" + urlencode({"path": "验收"})
        content = f"{resource}/ssh/content?" + urlencode({"path": f"验收/{filename}"})

        since = datetime.now(timezone.utc).isoformat()
        started = time.perf_counter()
        assert [(e["name"], e["kind"]) for e in must(me, "GET", tree)["entries"]] == [("验收", "dir")]
        listed_root = time.perf_counter()
        assert must(me, "GET", nested)["entries"][0]["path"] == f"验收/{filename}"
        listed_nested = time.perf_counter()
        downloaded = team(me, "GET", content, timeout=90)
        downloaded_at = time.perf_counter()
        assert (downloaded.status, downloaded.body) == (200, b"\x00test")
        logins = logins_since(since)
        print(f"SSH 登录 {logins} 次，列根目录 {(listed_root - started) * 1000:.1f} ms，"
              f"列子目录 {(listed_nested - listed_root) * 1000:.1f} ms，"
              f"下载 {(downloaded_at - listed_nested) * 1000:.1f} ms")
        assert logins == 1

        since = datetime.now(timezone.utc).isoformat()
        cut_connections()
        assert must(me, "GET", nested)["entries"][0]["name"] == filename
        assert logins_since(since) == 1

        new_password = secrets.token_hex(16)
        target(f"printf '%s\\n' '{remote_user}:{new_password}' | chpasswd", user="root")
        must(me, "PATCH", resource, {"ref": ref, "secret": new_password})
        since = datetime.now(timezone.utc).isoformat()
        with ThreadPoolExecutor(max_workers=2) as requests:
            listings = list(requests.map(lambda path: must(me, "GET", path), (tree, nested)))
        assert [listing["entries"][0]["name"] for listing in listings] == ["验收", filename]
        assert logins_since(since) == 1

        unreadable = f"{root}/验收/{filename}"
        target(f"chmod 000 '{unreadable}'")
        denied = team(me, "GET", content)
        assert (denied.status, denied.code) == (403, "team_project_ssh_permission_denied"), denied.body
        target(f"rm '{unreadable}'")
        missing = team(me, "GET", content)
        assert (missing.status, missing.code) == (404, "team_project_files_not_found"), missing.body

        acct = tmp_account()
        member = acct.login()
        must(me, "POST", f"/spaces/{space}/members", {"user_id": acct.user_id, "role": "member"})
        for path in (tree, content):
            denied = team(member, "GET", path)
            assert (denied.status, denied.code) == (403, "team_ssh_machine_forbidden"), denied.body
        must(me, "PATCH", f"/projects/{project}", {"lead_type": "member", "lead_id": acct.user_id})
        assert must(member, "GET", tree)["entries"][0]["name"] == "验收"
        must(me, "PATCH", f"/projects/{project}", {"lead_type": None, "lead_id": None})
        denied = team(member, "GET", tree)
        assert (denied.status, denied.code) == (403, "team_ssh_machine_forbidden"), denied.body

        must(me, "PATCH", resource, {"ref": {**ref, "dir": ""}})
        assert folder in [e["name"] for e in must(me, "GET", tree)["entries"]]
    finally:
        try:
            cut_connections()
        finally:
            target(f"userdel -fr '{remote_user}'", user="root")


@pytest.mark.case("W-1190")
def test_download_project_ssh_directory(me: Node, space: str, project: str) -> None:
    import base64
    import hashlib
    from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER

    root = f"/home/{TARGET_USER}/{acc_name('ssh-chunk')}"
    size = 21 * 1024 * 1024 + 7
    try:
        assert target_sh(f"mkdir -p '{root}/folder/empty' && truncate -s {size} '{root}/folder/example.bin'")[0] == 0
        assert target_sh(f"printf start | dd of='{root}/folder/example.bin' bs=1 conv=notrunc status=none && "
                         f"printf end | dd of='{root}/folder/example.bin' bs=1 seek={size - 3} conv=notrunc status=none")[0] == 0
        assert target_sh(f"ln -s /etc '{root}/folder/link'")[0] == 0
        machine = must(me, "POST", f"/projects/{project}/resources", {
            "kind": "ssh",
            "ref": {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password", "dir": root},
            "secret": TARGET_PASSWORD,
        })
        url = f"/project-resources/{machine['id']}/ssh"
        entries = must(me, "GET", f"{url}/tree?path=folder")["entries"]
        assert [item["name"] for item in entries] == ["empty", "example.bin"]
        info = must(me, "GET", f"{url}/stat?path=folder/example.bin")
        assert info["size"] == size
        actual = hashlib.sha256()
        offset = 0
        while offset < size:
            chunk = must(me, "GET", f"{url}/chunk?path=folder/example.bin&offset={offset}")
            data = base64.b64decode(chunk["data_b64"], validate=True)
            assert 0 < len(data) <= 1024 * 1024 and chunk["size"] == size
            actual.update(data)
            offset += len(data)
            assert chunk["eof"] == (offset == size)
        assert actual.hexdigest() == hashlib.sha256(b"start" + bytes(size - 8) + b"end").hexdigest()
        assert team(me, "GET", f"{url}/chunk?path=../&offset=0").status == 400
        assert team(me, "GET", f"{url}/chunk?path=folder/link/passwd&offset=0").status == 400
    finally:
        assert target_sh(f"rm -rf '{root}'")[0] == 0


@pytest.mark.case("W-1187")
def test_pick_project_ssh_directory(me: Node, space: str, project: str, tmp_account) -> None:
    from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER

    browse = f"/spaces/{space}/project-ssh-directories"
    resources = f"/projects/{project}/resources"
    ref = {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password"}
    home = f"/home/{TARGET_USER}"
    folder = acc_name("ssh-folder")
    try:
        assert target_sh(f"mkdir '{home}/{folder}' && touch '{home}/{folder}/acc-file'")[0] == 0
        draft = {"project_id": project, "ref": ref, "path": "~"}
        result = must(me, "POST", browse, {**draft, "secret": TARGET_PASSWORD})
        assert result["path"] == home and {"name": folder, "type": "dir"} in result["entries"]
        assert must(me, "POST", browse, {"ref": ref, "path": "~", "secret": TARGET_PASSWORD})["path"] == home
        assert must(me, "GET", resources) == []
        machine = must(me, "POST", resources, {"kind": "ssh", "ref": ref, "secret": TARGET_PASSWORD})
        edit = {**draft, "resource_id": machine["id"], "path": f"{home}/{folder}"}
        assert must(me, "POST", browse, edit) == {"path": f"{home}/{folder}", "entries": []}
        assert "dir" not in must(me, "GET", resources)[0]["ref"]

        acct = tmp_account()
        member = acct.login()
        must(me, "POST", f"/spaces/{space}/members", {"user_id": acct.user_id, "role": "member"})
        denied = team(member, "POST", browse, edit)
        assert (denied.status, denied.code) == (403, "team_ssh_machine_forbidden")
    finally:
        assert target_sh(f"rm -rf '{home}/{folder}'")[0] == 0


@pytest.mark.case("W-13")
def test_progress_and_delete_keeps_issues(me: Node, space: str, project: str, tmp_account) -> None:
    issues = [must(me, "POST", f"/spaces/{space}/issues", {"title": acc_name("issue"), "project_id": project,
                                                            "suppress_run": True})["id"] for _ in range(3)]
    must(me, "PATCH", f"/issues/{issues[0]}", {"status": "done"})
    must(me, "PATCH", f"/issues/{issues[1]}", {"status": "cancelled"})
    got = must(me, "GET", f"/projects/{project}")
    assert (got["done_count"], got["issue_count"], got["cancelled_count"]) == (1, 3, 1)
    progress = must(me, "GET", f"/projects/{project}/progress")
    assert (progress["scope"], progress["completed"], progress["started"], progress["cancelled"]) == (2, 1, 0, 1)
    assert progress["assignees"] == progress["labels"] == [{"key": "none", "count": 2, "completed": 1}]
    must(me, "POST", f"/projects/{project}/resources", {"kind": "awb", "ref": {"source": "git",
                                                                            "git_url": "https://gitlab.example/acc/app.git"}})

    acct = tmp_account()
    member = acct.login()
    must(me, "POST", f"/spaces/{space}/members", {"user_id": acct.user_id, "role": "member"})
    assert team(member, "DELETE", f"/projects/{project}").status == 403

    must(me, "DELETE", f"/projects/{project}")
    assert team(me, "GET", f"/projects/{project}").status == 404
    assert team(me, "GET", f"/projects/{project}/resources").status == 404
    for issue_id in issues:
        assert must(me, "GET", f"/issues/{issue_id}")["project_id"] is None


@pytest.mark.case("W-1188")
def test_copy_solo_ssh_host_to_employee_and_project(cp, me: Node, tmp_account) -> None:
    from test_team_employees import (
        TARGET_HOST, TARGET_PASSWORD, TARGET_USER, new_employee, space_with_employees, wait_owner,
    )

    alias = acc_name("solo-ssh")
    source = {"source_host_id": alias}
    machine = {"kind": "ssh", **source, "ref": {"dir": "/tmp"}}
    me.must("ssh_host_add", {"id": alias, "host": TARGET_HOST, "port": 22, "user": TARGET_USER,
                             "auth": "password", "secret": TARGET_PASSWORD})
    removed = False
    try:
        with space_with_employees(cp, me) as (space_id, employees):
            employee = new_employee(me, space_id, employees)
            wait_owner(str(me.login["node"]["id"]), f"/data/operators/{employee['username']}/home")
            employee_hosts = f"/employees/{employee['id']}/ssh-hosts"
            projects = f"/spaces/{space_id}/projects"
            project_id = must(me, "POST", projects, {"title": acc_name("project")})["id"]
            resources = f"/projects/{project_id}/resources"
            directories = f"/spaces/{space_id}/project-ssh-directories"

            account = tmp_account()
            other = account.login()
            must(me, "POST", f"/spaces/{space_id}/members", {"user_id": account.user_id, "role": "admin"})
            for path, fields in ((employee_hosts, source), (resources, machine)):
                denied = team(other, "POST", path, fields)
                assert (denied.status, denied.code) == (404, "team_solo_ssh_host_not_found"), denied.body

            assert must(me, "POST", directories, {"project_id": project_id, "path": "/tmp", **source})["path"] == "/tmp"
            assert must(me, "GET", resources) == []
            resource = must(me, "POST", resources, machine)
            assert resource["ref"]["dir"] == "/tmp" and resource["has_secret"]
            created = must(me, "POST", projects, {"title": acc_name("project"), "resources": [machine]})
            assert created["resources"][0]["has_secret"]

            must(me, "POST", employee_hosts, source)
            listed = must(me, "GET", employee_hosts)
            assert [host["id"] for host in listed["hosts"]] == [alias]
            assert TARGET_PASSWORD not in str([listed, resource, created])

            me.must("ssh_host_remove", {"id": alias})
            removed = True
            must(me, "POST", f"{employee_hosts}/test", {"id": alias})
            tree = must(me, "GET", f"/project-resources/{resource['id']}/ssh/tree?path=")
            assert isinstance(tree["entries"], list)
    finally:
        if not removed:
            me.must("ssh_host_remove", {"id": alias})
