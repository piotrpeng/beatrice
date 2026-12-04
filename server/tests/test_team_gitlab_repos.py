"""「在 GitLab 上新建」项目仓库：连接设组、建仓库（空 / 带上传内容）、保护 main、失败回滚。GitLab 用替身。"""

from __future__ import annotations

import base64
import io
import zipfile
from typing import Any

import pytest

from awb_cp.team import models as tm
from awb_cp.team import vcs
from awb_cp.team.core import iso
from test_team_projects import call, setup


class FakeGitLab:
    def __init__(self, fail_on: str = "") -> None:
        self.calls: list[tuple[str, str, Any]] = []
        self.fail_on = fail_on

    def __call__(self, instance_url: str, token: str, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        self.calls.append((method, path, body))
        if self.fail_on and self.fail_on in f"{method} {path}":
            raise vcs.GitLabHTTPError(f"GitLab returned HTTP 400 for {method} {path}: boom", 400)
        if path.startswith("/namespaces/"):
            if "nope" in path:
                raise vcs.GitLabHTTPError("not found", 404)
            return {"id": 42, "full_path": "kwork-projects"}
        if method == "POST" and path == "/projects":
            if body["path"] == "taken":
                raise vcs.GitLabHTTPError('GitLab returned HTTP 400 for POST /projects: {"path":["has already been taken"]}', 400)
            return {"id": 7, "http_url_to_repo": f"http://gitlab.x/kwork-projects/{body['path']}.git",
                    "web_url": f"http://gitlab.x/kwork-projects/{body['path']}"}
        if method == "DELETE" and path.endswith("/protected_branches/main"):
            raise vcs.GitLabHTTPError("not found", 404)
        return {}


@pytest.fixture
def gitlab(monkeypatch) -> FakeGitLab:
    fake = FakeGitLab()
    monkeypatch.setattr(vcs, "gitlab_request", fake)
    return fake


def connect(x, namespace: str = "kwork-projects") -> str:
    with x.h.ctx.session() as s:
        s.add(tm.TeamVcsConnection(id="tvcs_1", space_id="tsp", provider="gitlab", instance_url="http://gitlab.x",
                                   account_login="bot", access_token="glpat", connected_by=x.alice["id"],
                                   repo_namespace=namespace, created_at=iso(), updated_at=iso()))
    return "tvcs_1"


def zip_blob(x, files: dict[str, bytes]) -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("docs/", b"")
        for name, content in files.items():
            z.writestr(name, content)
    r = x.h.client.post("/team/v1/spaces/tsp/blobs", content=buf.getvalue(),
                        headers={**x.bob["headers"], "X-Filename": "src.zip", "Content-Type": "application/zip"})
    return r.json()["result"]["id"]


def test_set_repo_group_checks_gitlab(gitlab: FakeGitLab) -> None:
    x = setup()
    conn = connect(x, namespace="")
    got = call(x, "PATCH", f"/vcs/connections/{conn}", x.alice, {"repo_namespace": " kwork-projects/ "})
    assert got["repo_namespace"] == "kwork-projects"
    assert call(x, "PATCH", f"/vcs/connections/{conn}", x.alice, {"repo_namespace": "nope"},
                status=400)["code"] == "team_gitlab_namespace_not_found"
    assert call(x, "PATCH", f"/vcs/connections/{conn}", x.alice, {}, status=400)["code"] == "team_invalid"
    call(x, "PATCH", f"/vcs/connections/{conn}", x.bob, {"repo_namespace": ""}, status=403)
    assert call(x, "PATCH", f"/vcs/connections/{conn}", x.alice, {"repo_namespace": ""})["repo_namespace"] == ""


def test_new_repo_needs_a_configured_group(gitlab: FakeGitLab) -> None:
    x = setup()
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    body = {"kind": "awb", "ref": {"source": "new", "name": "app"}}
    assert call(x, "POST", f"/projects/{p['id']}/resources", x.bob, body,
                status=400)["code"] == "team_gitlab_repo_not_configured"
    connect(x, namespace="")
    assert call(x, "POST", f"/projects/{p['id']}/resources", x.bob, body,
                status=400)["code"] == "team_gitlab_repo_not_configured"
    assert gitlab.calls == []


def test_new_empty_repo_gets_readme_and_protected_main(gitlab: FakeGitLab) -> None:
    x = setup()
    connect(x)
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "温度工具"})
    res = call(x, "POST", f"/projects/{p['id']}/resources", x.bob, {"kind": "awb", "ref": {"source": "new"}})
    path = f"project-{p['id'][-8:]}"  # 中文名换不出 ASCII 路径
    assert res["ref"] == {"source": "git", "git_url": f"http://gitlab.x/kwork-projects/{path}.git"}
    create = next(b for m, pth, b in gitlab.calls if (m, pth) == ("POST", "/projects"))
    assert create == {"name": "温度工具", "path": path, "namespace_id": 42, "visibility": "private",
                      "default_branch": "main", "initialize_with_readme": True}
    assert ("POST", "/projects/7/protected_branches",
            {"name": "main", "push_access_level": 40, "merge_access_level": 40}) in gitlab.calls
    assert not any("/repository/commits" in pth for _m, pth, _b in gitlab.calls)


def test_new_repo_commits_the_uploaded_folder(gitlab: FakeGitLab) -> None:
    x = setup()
    connect(x)
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    blob = zip_blob(x, {"temp.py": b"print('hi')\n", "docs/a.md": b"# a\n"})
    res = call(x, "POST", f"/projects/{p['id']}/resources", x.bob,
               {"kind": "awb", "ref": {"source": "new", "name": "Temp Tool", "blob_id": blob}})
    assert res["ref"]["git_url"] == "http://gitlab.x/kwork-projects/temp-tool.git"
    create = next(b for m, pth, b in gitlab.calls if (m, pth) == ("POST", "/projects"))
    assert create["initialize_with_readme"] is False and create["path"] == "temp-tool"
    commit = next(b for m, pth, b in gitlab.calls if pth == "/projects/7/repository/commits")
    assert commit["branch"] == "main"
    assert {(a["file_path"], base64.b64decode(a["content"])) for a in commit["actions"]} == {
        ("temp.py", b"print('hi')\n"), ("docs/a.md", b"# a\n")}


def test_failed_upload_deletes_the_half_made_repo(monkeypatch) -> None:
    fake = FakeGitLab(fail_on="POST /projects/7/repository/commits")
    monkeypatch.setattr(vcs, "gitlab_request", fake)
    x = setup()
    connect(x)
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    blob = zip_blob(x, {"a.txt": b"a"})
    call(x, "POST", f"/projects/{p['id']}/resources", x.bob,
         {"kind": "awb", "ref": {"source": "new", "name": "app", "blob_id": blob}}, status=502)
    assert ("DELETE", "/projects/7", None) in fake.calls
    assert call(x, "GET", f"/projects/{p['id']}/resources", x.alice) == []


def test_name_already_taken_is_a_conflict(gitlab: FakeGitLab) -> None:
    x = setup()
    connect(x)
    p = call(x, "POST", "/spaces/tsp/projects", x.alice, {"title": "P"})
    assert call(x, "POST", f"/projects/{p['id']}/resources", x.bob,
                {"kind": "awb", "ref": {"source": "new", "name": "taken"}}, status=409)["code"] == "team_gitlab_repo_exists"


def test_unsafe_zip_paths_are_rejected() -> None:
    from awb_cp.team.core import TeamError
    from awb_cp.team.gitlab_repos import zip_files

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("../evil", b"x")
    with pytest.raises(TeamError):
        zip_files(buf.getvalue())

