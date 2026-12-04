"""项目共享文件夹（awb_cp/team/project_files.py）：成员浏览 / 上传 / 改名 / 删除 / 历史 / 恢复，节点按基线传回与冲突，
老资源转换，数字员工工具，Git 资源只读浏览。"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import zipfile
from types import SimpleNamespace
from urllib.parse import quote

import pytest

from awb_cp.team import models as tm
from awb_cp.team import project_files, vcs
from awb_cp.team.core import iso
from test_team_projects import MACHINE, call, setup


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def shared(x) -> SimpleNamespace:
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "Chip"})
    r = call(x, "POST", f"/projects/{p['id']}/resources", x.alice, {"kind": "awb", "ref": {"source": "shared"}})
    return SimpleNamespace(project=p["id"], id=r["id"], base=f"/team/v1/project-resources/{r['id']}/files")


def put(x, f, user, path: str, data: bytes, status: int = 200):
    r = x.h.client.put(f"{f.base}/content?path={quote(path)}", content=data, headers=user["headers"])
    assert r.status_code == status, r.text
    return r.json().get("result") if status == 200 else r.json()


def ls(x, f, user, path: str = "") -> list[dict]:
    return call(x, "GET", f"/project-resources/{f.id}/files?path={quote(path)}", user)["entries"]


def content(x, f, user, path: str) -> bytes:
    r = x.h.client.get(f"{f.base}/content?path={quote(path)}", headers=user["headers"])
    assert r.status_code == 200, r.text
    return r.content


def run_for(x, issue: str | None = None) -> str:
    with x.h.ctx.session() as s:
        s.add(tm.TeamRun(id="trun_1", space_id="tsp", employee_id=x.emp, status="running", node_id=x.h.default_node["id"],
                         issue_id=issue, created_at=iso(), engine="claude", model="m"))
    return "trun_1"


def node_put(x, f, path: str, data: bytes, base: str, run_id: str, **extra):
    query = f"path={quote(path)}&base={base}&run_id={run_id}" + "".join(f"&{k}={quote(v)}" for k, v in extra.items())
    return x.h.client.put(f"/team/node/v1/project-resources/{f.id}/files/content?{query}", content=data,
                          headers=x.h.default_node["headers"])


def test_member_browse_upload_move_delete_restore() -> None:
    x = setup()
    f = shared(x)
    assert ls(x, f, x.bob) == []
    put(x, f, x.bob, "报价/2026/q1.xlsx", b"v1")
    put(x, f, x.alice, "readme.md", b"# hi")
    call(x, "POST", f"/project-resources/{f.id}/files/folders", x.bob, {"path": "空文件夹"})
    top = ls(x, f, x.bob)
    assert [(e["name"], e["kind"]) for e in top] == [("报价", "dir"), ("空文件夹", "dir"), ("readme.md", "file")]
    assert top[0]["size_bytes"] == 2 and top[0]["item_count"] == 1
    assert top[2]["updated_by_type"] == "member" and top[2]["updated_by_id"] == x.alice["id"]
    assert [e["name"] for e in ls(x, f, x.bob, "报价/2026")] == ["q1.xlsx"]
    # 覆盖留历史；内容一样不记新版
    put(x, f, x.bob, "报价/2026/q1.xlsx", b"v2")
    put(x, f, x.bob, "报价/2026/q1.xlsx", b"v2")
    hist = call(x, "GET", f"/project-resources/{f.id}/files/history?path={quote('报价/2026/q1.xlsx')}", x.bob)
    assert [h["action"] for h in hist] == ["update", "create"] and content(x, f, x.bob, "报价/2026/q1.xlsx") == b"v2"
    old = x.h.client.get(f"{f.base}/content?version_id={hist[1]['id']}", headers=x.bob["headers"])
    assert old.content == b"v1" and old.headers["x-sha256"] == sha(b"v1")
    # 文件夹打 zip
    z = x.h.client.get(f"{f.base}/archive?path={quote('报价')}", headers=x.bob["headers"])
    assert zipfile.ZipFile(io.BytesIO(z.content)).namelist() == ["2026/q1.xlsx"]
    # 改名整个文件夹；文件下面不能再放东西；不能挪进自己
    call(x, "POST", f"/project-resources/{f.id}/files/move", x.bob, {"from": "报价", "to": "归档/报价"})
    assert [e["name"] for e in ls(x, f, x.bob, "归档/报价/2026")] == ["q1.xlsx"]
    assert put(x, f, x.bob, "readme.md/x", b"", status=400)["code"] == "team_project_file_not_dir"
    call(x, "POST", f"/project-resources/{f.id}/files/move", x.bob, {"from": "归档", "to": "归档/x"}, status=400)
    # 删除后能从「最近删除」找回
    call(x, "DELETE", f"/project-resources/{f.id}/files?path=readme.md", x.bob)
    gone = call(x, "GET", f"/project-resources/{f.id}/files/deleted", x.bob)
    assert [g["path"] for g in gone] == ["readme.md"] and gone[0]["deleted_by_id"] == x.bob["id"]
    call(x, "POST", f"/project-resources/{f.id}/files/restore", x.bob, {"version_id": gone[0]["id"]})
    assert content(x, f, x.bob, "readme.md") == b"# hi"
    assert call(x, "GET", f"/project-resources/{f.id}/files/deleted", x.bob) == []
    # 路径校验、空间外的人看不到
    for bad in ("../x", "a//b", "/", "a/./b"):
        assert put(x, f, x.bob, bad, b"x", status=400)["code"] == "team_invalid", bad
    call(x, "GET", f"/project-resources/{f.id}/files", x.carol, status=404)
    kinds = {e["type"] for e in x.h.events_for(x.alice)}
    assert "project_files:changed" in kinds


def test_quota_and_deleting_the_resource_drops_contents(monkeypatch) -> None:
    x = setup()
    f = shared(x)
    monkeypatch.setattr(project_files, "MAX_PROJECT_BYTES", 10)
    put(x, f, x.bob, "a.bin", b"12345678")
    assert put(x, f, x.bob, "b.bin", b"123", status=413)["code"] == "team_project_files_quota"
    put(x, f, x.bob, "a.bin", b"1234567890")  # 换掉同一个文件只算差额
    with x.h.ctx.session() as s:
        keys = [r.object_key for r in s.query(tm.TeamProjectFileVersion).filter_by(resource_id=f.id)]
    assert all(x.h.ctx.objects.exists(k) for k in keys)
    call(x, "DELETE", f"/project-resources/{f.id}", x.bob)
    assert not any(x.h.ctx.objects.exists(k) for k in keys)
    with x.h.ctx.session() as s:
        assert s.query(tm.TeamProjectFile).filter_by(resource_id=f.id).count() == 0


def test_node_writes_check_the_base_and_record_the_run() -> None:
    x = setup()
    f = shared(x)
    with x.h.ctx.session() as s:
        s.add(tm.TeamIssue(id="tis1", space_id="tsp", number=1, title="T", status="todo", creator_type="member",
                           creator_id=x.alice["id"], properties_json={}, last_activity_at=iso(), created_at=iso(),
                           updated_at=iso()))
    run = run_for(x, "tis1")
    put(x, f, x.bob, "a.md", b"base")
    man = x.h.client.get(f"/team/node/v1/project-resources/{f.id}/manifest", headers=x.h.default_node["headers"])
    assert man.json()["result"]["files"] == [{"path": "a.md", "kind": "file", "sha256": sha(b"base"), "size_bytes": 4}]
    # 基线对得上就写；记成这名员工、这次运行、这个任务
    assert node_put(x, f, "a.md", b"mine", sha(b"base"), run).status_code == 200
    row = ls(x, f, x.bob)[0]
    assert (row["updated_by_type"], row["updated_by_id"], row["run_id"], row["issue_id"]) == ("employee", x.emp, run, "tis1")
    # 基线对不上 → 409，带上现在的 sha；「应当还不存在」的也一样
    r = node_put(x, f, "a.md", b"again", sha(b"base"), run)
    assert r.status_code == 409 and r.json()["code"] == "team_project_file_conflict"
    assert r.json()["data"]["sha256"] == sha(b"mine")
    assert node_put(x, f, "a.md", b"x", "none", run).status_code == 409
    assert node_put(x, f, "a（Eve 的版本）.md", b"x", "none", run, conflict_of="a.md").status_code == 200
    assert next(e for e in ls(x, f, x.bob) if e["name"].startswith("a（"))["conflict_of"] == "a.md"
    # 删除要基线；别人改过的不删
    d = x.h.client.delete(f"/team/node/v1/project-resources/{f.id}/files?path=a.md&base={sha(b'base')}&run_id={run}",
                          headers=x.h.default_node["headers"])
    assert d.status_code == 409
    d = x.h.client.delete(f"/team/node/v1/project-resources/{f.id}/files?path=a.md&base={sha(b'mine')}&run_id={run}",
                          headers=x.h.default_node["headers"])
    assert d.status_code == 200 and [e["name"] for e in ls(x, f, x.bob)] == ["a（Eve 的版本）.md"]
    # 别的节点、不认识的运行、坏的 base 都不收
    assert node_put(x, f, "b.md", b"x", "none", "trun_nope").status_code == 404
    assert node_put(x, f, "b.md", b"x", "abc", run).status_code == 400


def test_legacy_resources_turn_into_shared_folders() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "Old"})
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("rtl/top.v", "module top;\n")
    blob = x.h.client.post("/team/v1/spaces/tsp/blobs", content=buf.getvalue(),
                           headers={**x.alice["headers"], "X-Filename": "old.zip"}).json()["result"]["id"]
    with x.h.ctx.session() as s:
        for rid, ref in (("tpr_empty", {"source": "empty"}), ("tpr_upload", {"source": "upload", "blob_id": blob})):
            s.add(tm.TeamProjectResource(id=rid, project_id=p["id"], space_id="tsp", kind="awb", ref_json=ref, label="",
                                         position=0, created_by=x.alice["id"], created_at=iso()))
    assert project_files.convert_legacy_resources(x.h.ctx) == 2
    assert project_files.convert_legacy_resources(x.h.ctx) == 0
    with x.h.ctx.session() as s:
        assert s.get(tm.TeamProjectResource, "tpr_empty").ref_json == {"source": "shared", "converted_from": "empty"}
        assert s.get(tm.TeamProjectResource, "tpr_upload").ref_json == {"source": "shared", "converted_from": "upload"}
    f = SimpleNamespace(id="tpr_upload", base="/team/v1/project-resources/tpr_upload/files")
    assert content(x, f, x.alice, "rtl/top.v") == b"module top;\n"
    assert "project_resource:updated" in [e["type"] for e in x.h.events_for(x.alice)]


def test_versions_are_pruned_but_the_current_content_stays(monkeypatch) -> None:
    x = setup()
    f = shared(x)
    monkeypatch.setattr(project_files, "KEEP_VERSIONS", 2)
    for n in range(4):
        put(x, f, x.bob, "a.txt", f"v{n}".encode())
    assert project_files.prune(x.h.ctx) == 2
    hist = call(x, "GET", f"/project-resources/{f.id}/files/history?path=a.txt", x.bob)
    assert len(hist) == 2 and content(x, f, x.bob, "a.txt") == b"v3"


def test_employee_tools_read_and_write_the_shared_folder() -> None:
    from awb_cp.team.core import RunIdentity
    from awb_cp.team.tools import project_file_delete, project_file_download, project_file_list, project_file_upload

    x = setup()
    f = shared(x)
    ident = RunIdentity(run_id=None, employee_id=x.emp, space_id="tsp", issue_id=None, chat_id=None,
                        originator_user_id=None)
    with x.h.ctx.session() as s:
        project_file_upload(s, x.h.ctx, ident, {"resource_id": f.id, "path": "notes/a.md", "content": "hello"})
        assert project_file_list(s, x.h.ctx, ident, {"resource_id": f.id})["entries"][0]["name"] == "notes"
        got = project_file_download(s, x.h.ctx, ident, {"resource_id": f.id, "path": "notes/a.md"})
        assert base64.b64decode(got["content_base64"]) == b"hello" and got["filename"] == "a.md"
        folder = project_file_download(s, x.h.ctx, ident, {"resource_id": f.id, "path": "notes"})
        assert folder["filename"] == "notes.zip"
        project_file_delete(s, x.h.ctx, ident, {"resource_id": f.id, "path": "notes"})
    assert ls(x, f, x.bob) == []


def test_employee_download_reports_lost_content(object_store) -> None:
    """文件内容在对象存储里丢了：员工下载工具报「文件内容丢失」，不是笼统的内部错误。"""
    from awb_cp.team.core import RunIdentity, TeamNotFound
    from awb_cp.team.tools import project_file_download, project_file_upload

    x = setup()
    f = shared(x)
    ident = RunIdentity(run_id=None, employee_id=x.emp, space_id="tsp", issue_id=None, chat_id=None,
                        originator_user_id=None)
    with x.h.ctx.session() as s:
        project_file_upload(s, x.h.ctx, ident, {"resource_id": f.id, "path": "notes/a.md", "content": "hello"})
    object_store.objects.clear()
    with x.h.ctx.session() as s:
        for path in ("notes/a.md", "notes"):
            with pytest.raises(TeamNotFound) as err:
                project_file_download(s, x.h.ctx, ident, {"resource_id": f.id, "path": path})
            assert err.value.code == "team_project_file_not_found"


def test_git_resource_is_browsable_read_only_through_the_connected_gitlab(monkeypatch) -> None:
    calls: list[str] = []
    size_queries: list[dict] = []

    def fake(instance, token, method, path, body=None):  # noqa: ANN001, ANN202
        calls.append(path)
        if path == "/projects/grp%2Fapp":
            return {"default_branch": "main"}
        if "/repository/tree" in path:
            return [
                {"path": "src", "name": "src", "type": "tree"},
                {"id": "readme-oid", "path": "README.md", "name": "README.md", "type": "blob"},
                {"id": "empty-oid", "path": "empty.txt", "name": "empty.txt", "type": "blob"},
                {"id": "old-oid", "path": "changed.txt", "name": "changed.txt", "type": "blob"},
            ]
        if "/repository/files/" in path:
            return {"content": base64.b64encode(b"# app").decode()}
        raise AssertionError(path)

    def fake_graphql(request, *, timeout):
        assert 0 < timeout <= 10
        assert request.full_url == "http://gitlab.x/api/graphql"
        assert request.get_method() == "POST"
        assert request.get_header("Private-token") == "t"
        payload = json.loads(request.data)
        size_queries.append(payload["variables"])
        assert "nodes { oid size }" in payload["query"]
        return io.BytesIO(json.dumps({"data": {"project": {"repository": {"blobs": {"nodes": [
            {"oid": "empty-oid", "size": 0},
            {"oid": "readme-oid", "size": "5"},
            {"oid": "new-oid", "size": 42},
        ]}}}}}).encode())

    monkeypatch.setattr(vcs, "gitlab_request", fake)
    monkeypatch.setattr(vcs.urllib.request, "urlopen", fake_graphql)
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "Git"})
    r = call(x, "POST", f"/projects/{p['id']}/resources", x.alice,
             {"kind": "awb", "ref": {"source": "git", "git_url": "http://gitlab.x/grp/app.git"}})
    # 没连这台 GitLab：看不了，桌面只给「在浏览器打开」
    assert call(x, "GET", f"/project-resources/{r['id']}/git/tree", x.bob, status=404)["code"] == \
        "team_project_git_unbrowsable"
    with x.h.ctx.session() as s:
        s.add(tm.TeamVcsConnection(id="tvc1", space_id="tsp", provider="gitlab", instance_url="http://gitlab.x",
                                   access_token="t", account_login="bot", webhook_secret_hash="s", connected_by=x.alice["id"],
                                   created_at=iso(), updated_at=iso()))
    tree = call(x, "GET", f"/project-resources/{r['id']}/git/tree", x.bob)
    assert [(e["name"], e["kind"], e.get("blob_oid")) for e in tree["entries"]] == [
        ("src", "dir", None), ("changed.txt", "file", "old-oid"),
        ("empty.txt", "file", "empty-oid"), ("README.md", "file", "readme-oid"),
    ]
    assert not size_queries
    assert calls == ["/projects/grp%2Fapp/repository/tree?per_page=100&page=1"]
    sizes_path = f"/project-resources/{r['id']}/git/sizes"
    paths = ["README.md", "empty.txt", "changed.txt"]
    call(x, "POST", sizes_path, x.carol, {"paths": paths}, status=404)
    call(x, "POST", sizes_path, x.bob, {"paths": ["a"] * 1001}, status=400)
    call(x, "POST", sizes_path, x.bob, {"paths": [""]}, status=400)
    sizes = call(x, "POST", sizes_path, x.bob, {"paths": [*paths, "README.md"]})
    assert sizes == {"sizes": {"readme-oid": 5, "empty-oid": 0, "new-oid": 42}}
    assert size_queries == [{"project": "grp/app", "ref": "HEAD", "paths": paths}]
    raw = x.h.client.get(f"/team/v1/project-resources/{r['id']}/git/content?path=README.md", headers=x.bob["headers"])
    assert raw.content == b"# app" and any("ref=main" in c for c in calls)
    call(x, "GET", f"/project-resources/{r['id']}/git/tree", x.carol, status=404)


    upstream_responses = []

    class ArchiveResponse(io.BytesIO):
        def read(self, size=-1):
            assert 0 < size <= 256 * 1024
            return super().read(size)

    def fake_archive(request, *, timeout):
        assert request.full_url == "http://gitlab.x/api/v4/projects/grp%2Fapp/repository/archive.zip?path=src"
        assert dict(request.header_items())["Private-token"] == "t"
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr("app-main/src/readme.md", b"app")
        response = ArchiveResponse(data.getvalue())
        response.headers = {"Content-Length": str(len(data.getvalue()))}
        upstream_responses.append(response)
        return response

    monkeypatch.setattr(vcs.urllib.request, "urlopen", fake_archive)
    archive_path = f"/project-resources/{r['id']}/git/archive?path=src"
    call(x, "GET", archive_path, x.carol, status=404)
    downloaded = x.h.client.get(f"/team/v1{archive_path}", headers=x.bob["headers"])
    assert downloaded.status_code == 200
    assert len(upstream_responses) == 1 and upstream_responses[0].closed
    assert downloaded.headers["content-disposition"] == 'attachment; filename="src.zip"'
    with zipfile.ZipFile(io.BytesIO(downloaded.content)) as contents:
        assert contents.read("app-main/src/readme.md") == b"app"

def test_git_sizes_preserves_completed_batches_when_a_later_batch_fails(monkeypatch) -> None:
    blobs = [{"id": str(i), "path": f"src/{i:03}.txt", "name": f"{i:03}.txt", "type": "blob"}
             for i in range(102)]
    batches: list[list[str]] = []

    def list_tree(instance, token, method, path):
        assert "&ref=release%2Fnext&path=src" in path
        return blobs[:100] if "&page=1&" in path else blobs[100:]

    def fetch_sizes(instance, token, project, ref, paths, *, timeout):
        assert ref == "release/next"
        batches.append(paths)
        if len(batches) == 1:
            return {entry["id"]: 1 for entry in blobs[:50]}
        raise vcs.GitLabHTTPError("metadata unavailable", 503)

    monkeypatch.setattr(vcs, "gitlab_request", list_tree)
    monkeypatch.setattr(vcs, "gitlab_blob_sizes", fetch_sizes)
    entries = project_files.git_tree("http://gitlab.x", "t", "grp/app", "release/next", "src")
    assert batches == []
    assert [entry["path"] for entry in entries] == [entry["path"] for entry in blobs]
    assert [entry["blob_oid"] for entry in entries] == [entry["id"] for entry in blobs]
    sizes = project_files.git_sizes("http://gitlab.x", "t", "grp/app", "release/next", [e["path"] for e in entries])
    assert batches == [[entry["path"] for entry in blobs[:50]], [entry["path"] for entry in blobs[50:100]]]
    assert sizes == {entry["id"]: 1 for entry in blobs[:50]}

def test_ssh_browse_pins_host_identity_on_the_resource(monkeypatch) -> None:
    from awb_cp.team import employees

    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "SSH"})
    resource_path = f"/projects/{p['id']}/resources"
    resource = call(x, "POST", resource_path, x.alice, {"kind": "ssh", "ref": MACHINE, "secret": "pw"})
    tree = f"/project-resources/{resource['id']}/ssh/tree?path="
    fingerprint = base64.b64encode(bytes(32)).decode()
    pins = []

    def node(ctx, user_id, method, args, **kwargs):
        assert method == "team_project_ssh_files"
        assert args["resource_id"] == resource["id"]
        pins.append(args["fingerprint"])
        return {"entries": [], "fingerprint": fingerprint}

    monkeypatch.setattr(employees, "_node", node)

    call(x, "PATCH", f"/projects/{p['id']}", x.bob,
         {"lead_type": "member", "lead_id": x.bob["id"]}, status=403)
    # New logins already pin the host during the successful probe.
    call(x, "GET", tree, x.alice)
    with x.h.ctx.session() as session:
        row = session.get(tm.TeamProjectResource, resource["id"])
        row.ref_json = {key: value for key, value in row.ref_json.items() if key != "ssh_fingerprint"}
    # Older resources are pinned on the first successful browse.
    call(x, "GET", tree, x.alice)
    call(x, "PATCH", f"/project-resources/{resource['id']}", x.alice,
         {"ref": {**MACHINE, "dir": "/data/other"}})
    call(x, "GET", tree, x.alice)
    assert pins == [fingerprint, "", fingerprint]
    assert "ssh_fingerprint" not in call(x, "GET", resource_path, x.alice)[0]["ref"]


@pytest.mark.parametrize("raw", ["a", "a/b.txt", "中文/文件 名.md"])
def test_norm_path_accepts_plain_paths(raw: str) -> None:
    assert project_files.norm_path(raw) == raw and project_files.norm_path("/" + raw + "/") == raw


def test_a_new_shared_folder_can_start_from_a_local_folder() -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "Seed"})
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("docs/plan.md", "# plan")
    blob = x.h.client.post("/team/v1/spaces/tsp/blobs", content=buf.getvalue(),
                           headers={**x.bob["headers"], "X-Filename": "seed.zip"}).json()["result"]["id"]
    r = call(x, "POST", f"/projects/{p['id']}/resources", x.bob, {"kind": "awb", "ref": {"source": "shared", "blob_id": blob}})
    assert r["ref"] == {"source": "shared"}
    f = SimpleNamespace(id=r["id"], base=f"/team/v1/project-resources/{r['id']}/files")
    assert content(x, f, x.bob, "docs/plan.md") == b"# plan"
    assert ls(x, f, x.bob, "docs")[0]["updated_by_id"] == x.bob["id"]


def test_deleting_the_space_drops_shared_folder_contents_and_history(object_store) -> None:
    """删整个团队空间：共享文件夹的当前内容和历史版本在对象存储里也一起删掉，不留着占空间。"""
    x = setup()
    f = shared(x)
    put(x, f, x.alice, "a.txt", b"v1")
    put(x, f, x.alice, "a.txt", b"v2")
    with x.h.ctx.session() as s:
        keys = {r.object_key for r in s.query(tm.TeamProjectFileVersion)} | {r.object_key for r in s.query(tm.TeamProjectFile)}
    assert len(keys) == 2 and keys <= set(object_store.objects)
    r = x.h.client.delete("/team/v1/spaces/tsp", headers=x.alice["headers"])
    assert r.status_code == 200, r.text
    assert not keys & set(object_store.objects)

def test_node_cannot_deliver_shared_files_after_revocation() -> None:
    x = setup()
    resource = shared(x)
    run = run_for(x)
    endpoint = f"/team/node/v1/runs/{run}/delivery-permission"
    headers = x.h.default_node["headers"]
    assert x.h.client.post(endpoint, headers=headers).json()["result"] == {"allowed": True}
    with x.h.ctx.session() as session:
        task = session.get(tm.TeamRun, run)
        task.originator_user_id = x.bob["id"]
        session.get(tm.TeamEmployee, x.emp).access = "private"
    assert x.h.client.post(endpoint, headers=headers).json()["result"] == {"allowed": False}
    assert node_put(x, resource, "stopped.md", b"local", "none", run).status_code == 403
    with x.h.ctx.session() as session:
        task = session.get(tm.TeamRun, run)
        session.get(tm.TeamEmployee, x.emp).access = "space"
        task.status = "cancelled"
        task.failure_reason = "project_access_blocked"
        task.cancelled_by_type = "system"
    assert x.h.client.post(endpoint, headers=headers).json()["result"] == {"allowed": False}
    assert node_put(x, resource, "stopped.md", b"local", "none", run).status_code == 403
    assert ls(x, resource, x.bob) == []
