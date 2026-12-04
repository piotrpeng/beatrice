"""第 3 项节点：项目工作区（clone / fetch / zip / 空目录）与任务 worktree。

真实路径里 git 经 spawn_as_operator（root + bwrap）跑；这里把 ``repos.run_git`` 换成直接跑 git，
其余（路径校验、argv、凭据注入、解压）走真代码。root 才能验的属主部分单独 skip。
"""

from __future__ import annotations

import os
import shutil
import subprocess
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common.store.types import Operator, Workspace
from awb_node.team import install_admin_handlers, repos

GIT_ID = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x"}


def sh(cwd: Path, *args: str) -> str:
    env = {"PATH": os.environ["PATH"], "HOME": str(cwd), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID}
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


class FakeStore:
    def __init__(self) -> None:
        self.rows: dict[str, Workspace] = {}

    def get_workspace(self, op: Operator, name: str) -> Workspace | None:
        return self.rows.get(name)

    def create_workspace(self, op: Operator, name: str) -> Workspace:
        path = Path(op.personal_root) / "workspaces" / name
        path.mkdir(parents=True)
        self.rows[name] = Workspace(f"ws_{name}", op.id, name, str(path), "t")
        return self.rows[name]


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    calls: list[tuple[list[str], dict[str, str]]] = []

    def fake_run(settings, operator, args, *, cwd, config, timeout, extra_env=None, executable="git", stdin=b"", **kwargs):  # noqa: ANN001
        e = repos.with_git_config({"PATH": os.environ["PATH"], "HOME": str(tmp_path), "GIT_CONFIG_NOSYSTEM": "1",
                                   **GIT_ID, **(extra_env or {})}, config)
        calls.append((list(args), e))
        p = subprocess.run([executable, *args], cwd=cwd, env=e, capture_output=True, text=True, timeout=timeout, input=stdin.decode())
        return p.returncode, p.stdout, p.stderr

    monkeypatch.setattr(repos, "run_git", fake_run)
    monkeypatch.setattr("awb_common.admin.platform_settings.gitlab_base_url", lambda: "https://gitlab.corp")
    src = tmp_path / "src"
    src.mkdir()
    sh(src, "init", "-q", "-b", "main")
    (src / "a.txt").write_text("one\n")
    sh(src, "add", "-A")
    sh(src, "commit", "-q", "-m", "init")
    sh(src, "branch", "dev")
    bare = tmp_path / "src.git"
    sh(tmp_path, "clone", "-q", "--bare", str(src), str(bare))
    op = Operator(id="op1", name="op1", display_name="Emp", personal_root=str(tmp_path / "op1"), created_at="t")
    (tmp_path / "op1" / "workspaces").mkdir(parents=True)
    data = tmp_path / "data"
    data.mkdir()
    def fake_scope(settings, operator, cwd, *, transport=False):
        state = Path(settings.data_dir) / "fake-transport"
        state.mkdir(parents=True, exist_ok=True)
        return SimpleNamespace(state=state)
    monkeypatch.setattr(repos, "platform_git_scope", fake_scope)
    settings = SimpleNamespace(data_dir=data)
    return SimpleNamespace(tmp=tmp_path, src=src, bare=bare, op=op, store=FakeStore(), calls=calls, settings=settings)


def prepare(e: SimpleNamespace, **kw):  # noqa: ANN201
    return repos.prepare_project_workspace(e.settings, e.store, e.op, **kw)


def code(fn) -> str:  # noqa: ANN001
    with pytest.raises(repos.RepoError) as info:
        fn()
    return info.value.code


def checkout(env, workspace, branch, *, ref=None, start_from=None):  # noqa: ANN001
    path = repos.issue_dir(env.store, env.op, workspace, branch)
    refs = repos.checkout(env.settings, env.op, path, branch, git_url=str(env.bare), ref=ref,
                          start_from=start_from, env={}, gitlab_hosts=[])
    return path, refs


def test_git_clone_then_fetch(env: SimpleNamespace) -> None:
    task, refs = checkout(env, "tp-a-b", "agent/e/s-1")
    assert refs["base_ref"] == sh(env.src, "rev-parse", "HEAD")
    assert (task / "a.txt").read_text() == "one\n"
    assert (task / ".git").is_dir()
    assert all("--no-local" in argv for argv, _ in env.calls if argv[0] == "clone")
    assert sh(task, "remote", "get-url", "origin") == str(env.bare)

    (env.src / "b.txt").write_text("two\n")
    sh(env.src, "add", "-A")
    sh(env.src, "commit", "-q", "-m", "second")
    sh(env.src, "push", "-q", str(env.bare), "main")
    second, second_refs = checkout(env, "tp-a-b", "agent/e/s-2", ref="dev")
    assert second_refs["base_ref"] == sh(env.src, "rev-parse", "dev")
    assert sh(second, "rev-parse", "origin/main") == sh(env.src, "rev-parse", "main")
    assert not (task / "b.txt").exists()
    assert code(lambda: checkout(env, "tp-a-b", "agent/e/s-3", ref="nope")) == "team_repo_ref_not_found"


def test_twenty_checkouts_share_one_immutable_published_pack(env: SimpleNamespace) -> None:
    inodes = set()
    for index in range(20):
        checkout_path, _ = checkout(env, "tp-shared", f"agent/e/s-{index}")
        view = repos.published_view_path(env.settings, env.op, checkout_path)
        pack, = (view / "pack").glob("*.pack")
        assert not pack.stat().st_mode & 0o222
        assert not list((checkout_path / ".git" / "objects" / "pack").glob("*.pack"))
        assert (checkout_path / ".git" / "objects" / "info" / "alternates").read_text().strip() == str(view)
        assert sh(checkout_path, "rev-parse", "HEAD") == sh(env.src, "rev-parse", "HEAD")
        inodes.add((pack.stat().st_dev, pack.stat().st_ino))
    assert len(inodes) == 1


def test_deleted_remote_branch_objects_do_not_seed_new_checkouts(env: SimpleNamespace) -> None:
    sh(env.src, "switch", "dev")
    (env.src / "former-release.txt").write_text("formerly published")
    sh(env.src, "add", "-A")
    sh(env.src, "commit", "-qm", "release")
    published = sh(env.src, "rev-parse", "HEAD")
    sh(env.src, "push", str(env.bare), "dev")
    first, _ = checkout(env, "tp-a-b", "agent/e/s-1", ref="dev")
    assert (first / "former-release.txt").exists()
    sh(env.src, "push", str(env.bare), "--delete", "dev")
    second, _ = checkout(env, "tp-a-b", "agent/e/s-2")
    assert subprocess.run(["git", "cat-file", "-e", published], cwd=second, capture_output=True).returncode != 0
    assert sh(first, "rev-parse", "HEAD") == published


def test_worksite_git_views_are_limited_to_the_selected_public_project(env: SimpleNamespace) -> None:
    public = "tp-1234567890-0123456789"
    other = "tp-0123456789-1234567890"
    first, _ = checkout(env, public, "agent/e/s-1")
    second, _ = checkout(env, public, "agent/e/s-2")
    third, _ = checkout(env, other, "agent/e/s-3")
    chat, _ = checkout(env, f"team-chat-12345678-{public}", "agent/e/chat")
    state = lambda path: repos.published_view_path(env.settings, env.op, path)
    workspace = first.parents[2]
    assert set(repos.worksite_git_views(env.settings, env.op, workspace)) == {state(first), state(second)}
    assert repos.worksite_git_views(env.settings, env.op, workspace, first) == (state(first),)
    assert repos.worksite_git_views(env.settings, env.op, workspace, third) == ()
    assert repos.worksite_git_views(env.settings, env.op, chat.parents[2], chat) == ()


def test_account_transfer_restores_published_view_without_remote(env: SimpleNamespace) -> None:
    branch = "agent/e/s-1"
    prior, refs = checkout(env, "tp-a-b", branch)
    (prior / "unpublished").write_text("private object")
    sh(prior, "add", "-A")
    sh(prior, "commit", "-qm", "work")
    private = sh(prior, "rev-parse", "HEAD")

    destination = replace(env.op, id="new-op", personal_root=str(env.tmp / "new-op"))
    target_root = Path(destination.personal_root) / "workspaces"
    target = target_root / prior.relative_to(Path(env.op.personal_root) / "workspaces")
    shutil.copytree(prior, target)
    source = repos.published_root(env.settings, env.op)
    staged = env.tmp / "staged"
    shutil.copytree(source, staged, ignore=shutil.ignore_patterns("pack"))
    restored_view = repos.ensure_published_view(env.settings, destination, target)
    view_inode = restored_view.stat().st_ino
    for _ in range(2):
        repos.restore_published_views(env.settings, destination, staged)
        moved = repos.resume_checkout(env.settings, destination, target, target.parents[2], branch,
                                      git_url="file:///unreachable", ref=None, start_from=None)
        assert moved["base_ref"] == refs["base_ref"] and moved["start_ref"] == refs["start_ref"]
        assert sh(target, "rev-parse", "HEAD") == private
        assert sh(target, "cat-file", "-t", refs["base_ref"]) == "commit"
        assert restored_view.stat().st_ino == view_inode
        assert (target / ".git/objects/info/alternates").read_text().strip() == str(restored_view)


def test_gitlab_token_only_goes_to_gitlab_host_and_never_into_argv(env: SimpleNamespace) -> None:
    cfg = repos.auth_config("https://gitlab.corp/team/app.git", {"GITLAB_TOKEN": "glpat-secret"})
    assert cfg[0][0] == "http.https://gitlab.corp/.extraHeader" and cfg[0][1].startswith("Authorization: Basic ")
    assert repos.auth_config("https://evil.example/x.git", {"GITLAB_TOKEN": "glpat-secret"}) == []
    assert repos.auth_config("https://git.mine/x.git", {"GITLAB_TOKEN": "t", "GITLAB_URL": "https://git.mine"}) != []
    # 团队空间连过的 GitLab 也认，不用再给员工配 GITLAB_URL
    assert repos.auth_config("http://192.0.2.222/a/b.git", {"GITLAB_TOKEN": "t"}, ["http://192.0.2.222"]) != []
    assert repos.auth_config("http://192.0.2.223/a/b.git", {"GITLAB_TOKEN": "t"}, ["http://192.0.2.222"]) == []
    assert repos.auth_config("git@gitlab.corp:team/app.git", {"GITLAB_TOKEN": "t"}) == []
    assert repos.auth_config("https://gitlab.corp/x.git", {}) == []

    env_ = repos.with_git_config({"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "safe.directory"}, cfg)
    assert env_["GIT_CONFIG_COUNT"] == "2" and env_["GIT_CONFIG_KEY_1"] == cfg[0][0]
    assert "ext" not in env_["GIT_ALLOW_PROTOCOL"].split(":")

    # 克隆失败也无妨，只看令牌走了哪条路
    code(lambda: prepare(env, workspace="tp-tok", git_url="https://gitlab.corp:1/x.git",
                         env={"GITLAB_TOKEN": "glpat-secret"}))
    args, e = env.calls[-1]
    assert not any("glpat" in a for a in args)
    assert any(k.startswith("GIT_CONFIG_VALUE") and "Basic" in v for k, v in e.items())
    config = Path(env.op.personal_root) / "workspaces" / "tp-tok"
    assert not any("glpat" in p.read_text(errors="ignore") for p in config.rglob("*") if p.is_file())


def test_bad_inputs_rejected(env: SimpleNamespace) -> None:
    assert code(lambda: prepare(env, workspace="../x", git_url=str(env.bare))) == "bad_params"
    assert code(lambda: prepare(env, workspace="tp-x", git_url="--upload-pack=sh")) == "bad_params"
    assert code(lambda: prepare(env, workspace="tp-x", git_url=None)) == "bad_params"


def test_symlinked_workspace_or_repo_refused(env: SimpleNamespace) -> None:
    outside = env.tmp / "outside"
    outside.mkdir()
    link = Path(env.op.personal_root) / "workspaces" / "tp-link"
    link.symlink_to(outside)
    env.store.rows["tp-link"] = Workspace("ws", "op1", "tp-link", str(link), "t")
    assert code(lambda: prepare(env, workspace="tp-link", git_url=str(env.bare))) == "fs_path_escape"

    transport_root = env.settings.data_dir / "fake-transport"
    transport_root.mkdir()
    (transport_root / repos.CACHE_DIR).symlink_to(outside)
    assert code(lambda: prepare(env, workspace="tp-r", git_url=str(env.bare))) == "fs_path_escape"
    assert code(lambda: repos.checkout_refs(None, env.op, env.src)) == "fs_path_escape"


def test_independent_checkout_lifecycle(env: SimpleNamespace) -> None:
    branch = "agent/emp-a/eng-1"
    wt, refs = checkout(env, "tp-wt", branch)
    assert wt == Path(env.op.personal_root) / "workspaces/tp-wt/worktrees/emp-a/eng-1"
    assert sh(wt, "rev-parse", "--abbrev-ref", "HEAD") == branch
    assert subprocess.run(["git", "rev-parse", "--abbrev-ref", "@{u}"], cwd=wt, capture_output=True).returncode != 0

    (wt / "a.txt").write_text("changed\n")
    assert repos.drop_empty_issue_branch(env.settings, env.op, wt, branch, base_ref=refs["start_ref"]) is False
    sh(wt, "commit", "-qam", "work")
    private = sh(wt, "rev-parse", "HEAD")
    assert repos.drop_empty_issue_branch(env.settings, env.op, wt, branch, base_ref=refs["start_ref"]) is False
    wt2, refs2 = checkout(env, "tp-wt", branch)
    assert wt2 == wt and refs2 == refs and (wt2 / "a.txt").read_text() == "changed\n"

    empty = "agent/emp-a/eng-2"
    wt3, empty_refs = checkout(env, "tp-wt", empty)
    assert subprocess.run(["git", "cat-file", "-e", private], cwd=wt3, capture_output=True).returncode != 0
    assert repos.drop_empty_issue_branch(env.settings, env.op, wt3, empty, base_ref=empty_refs["start_ref"]) is True
    assert not list(wt3.iterdir())

    chat, chat_refs = checkout(env, "team-chat-history", "agent/emp-a/chat-history")
    sh(chat, "update-ref", "refs/kwork/savepoints/team-chat-history", "HEAD")
    assert repos.drop_empty_issue_branch(env.settings, env.op, chat, "agent/emp-a/chat-history",
                                        base_ref=chat_refs["start_ref"]) is False

    assert code(lambda: checkout(env, "tp-wt", "kwork/x")) == "bad_params"
    assert code(lambda: checkout(env, "tp-wt", "agent/a/../../x")) == "bad_params"


def test_branch_is_pushed_only_with_new_commits_and_handoff_starts_from_it(env: SimpleNamespace) -> None:
    branch_a, branch_b = "agent/e1/s-1", "agent/e2/s-1"
    a, first = checkout(env, "tp-a", branch_a)
    base = first["start_ref"]
    assert repos.push_issue_branch(env.settings, env.op, a, branch_a, start_ref=base, auth=[], git_url=str(env.bare)) is None
    (a / "temp.py").write_text("print('hi')\n")
    sh(a, "add", "-A")
    sh(a, "commit", "-q", "-m", "work")
    blocked = repos.push_issue_branch(env.settings, env.op, a, branch_a, start_ref=base, auth=[],
                                      git_url=str(env.bare), authorize=lambda: False)
    assert blocked["ok"] is False and blocked["reason"] == "access_revoked"
    assert subprocess.run(["git", "show-ref", "--verify", "--quiet", f"refs/heads/{branch_a}"],
                          cwd=env.bare).returncode == 1
    pushed = repos.push_issue_branch(env.settings, env.op, a, branch_a, start_ref=base, auth=[], git_url=str(env.bare))
    assert pushed == {"ok": True, "sha": sh(a, "rev-parse", "HEAD")}
    assert sh(env.bare, "rev-parse", branch_a) == pushed["sha"]

    b, second = checkout(env, "tp-b", branch_b, start_from=branch_a)
    assert second["start_ref"] == pushed["sha"]
    assert (b / "temp.py").read_text() == "print('hi')\n"
    assert repos.push_issue_branch(env.settings, env.op, b, branch_b, start_ref=second["start_ref"], auth=[], git_url=str(env.bare)) is None
    (b / "b.txt").write_text("b\n")
    sh(b, "add", "-A")
    sh(b, "commit", "-q", "-m", "b")
    sh(b, "remote", "set-url", "origin", str(env.tmp / "poisoned.git"))
    hook = b / ".git" / "hooks" / "pre-push"
    hook.write_text("#!/bin/sh\nexit 123\n")
    hook.chmod(0o755)
    pushed = repos.push_issue_branch(env.settings, env.op, b, branch_b, start_ref=second["start_ref"], auth=[],
                                    git_url=str(env.bare))
    assert pushed["ok"] is True
    failed = repos.push_issue_branch(env.settings, env.op, b, branch_b, start_ref=second["start_ref"], auth=[],
                                    git_url=str(env.tmp / "gone.git"))
    assert failed["ok"] is False and "gone.git" in failed["error"]


def test_legacy_checkout_migration_preserves_dirty_files_index_and_private_commit(env: SimpleNamespace) -> None:
    branch = "agent/e/s-1"
    wt = repos.issue_dir(env.store, env.op, "tp-legacy", branch)
    ws = wt.parents[2]
    legacy = ws / repos.LEGACY_REPO_DIR
    sh(ws, "clone", str(env.bare), str(legacy))
    sh(legacy, "worktree", "add", "-b", branch, str(wt), "origin/HEAD")
    (wt / "private").write_text("old private commit")
    sh(wt, "add", "private")
    sh(wt, "commit", "-qm", "private")
    private = sh(wt, "rev-parse", "HEAD")
    (wt / "private").write_text("staged")
    sh(wt, "add", "private")
    (wt / "private").write_text("unstaged")
    (wt / "untracked").write_text("untracked")
    sibling = repos.issue_dir(env.store, env.op, "tp-legacy", "agent/e/s-2")
    sh(legacy, "worktree", "add", "-b", "agent/e/s-2", str(sibling), "origin/HEAD")
    (sibling / "sibling").write_text("sibling secret")
    sh(sibling, "add", "sibling")
    sh(sibling, "commit", "-qm", "sibling")
    sibling_tip = sh(sibling, "rev-parse", "HEAD")
    (sibling / "sibling").write_text("another sibling secret")
    sh(sibling, "add", "sibling")
    staged_sibling = sh(sibling, "rev-parse", ":sibling")

    # The original chat's rewind snapshots are private refs in the old common Git directory.
    chat_ref = "refs/kwork/savepoints/team-chat-tch_a"
    sibling_snapshot = "refs/kwork/savepoints/team-chat-tch_b"
    sh(wt, "update-ref", chat_ref, private)
    sh(sibling, "update-ref", sibling_snapshot, sibling_tip)
    prior = sh(wt, "status", "--porcelain")
    inode = wt.stat().st_ino
    refs = repos.resume_checkout(env.settings, env.op, wt, ws, branch, git_url=str(env.bare),
                                  ref="agent/e/s-2", start_from=None, chat_id="tch_a")
    assert refs["repo"] == str(wt) and (wt / ".git").is_dir() and wt.stat().st_ino == inode
    assert sh(wt, "rev-parse", "HEAD") == private
    assert sh(wt, "show", ":private") == "staged"
    assert sh(wt, "status", "--porcelain") == prior
    assert (wt / "private").read_text() == "unstaged"
    assert (wt / "untracked").read_text() == "untracked"
    assert sh(wt, "for-each-ref", "--format=%(refname)").splitlines() == [chat_ref, f"refs/heads/{branch}"]
    assert sh(wt, "rev-parse", chat_ref) == private
    for private_sibling in (sibling_tip, staged_sibling):
        assert subprocess.run(["git", "cat-file", "-e", private_sibling], cwd=wt, capture_output=True).returncode != 0


def test_legacy_private_branch_survives_removed_working_directory(env: SimpleNamespace) -> None:
    branch = "agent/e/s-1"
    wt = repos.issue_dir(env.store, env.op, "tp-legacy", branch)
    workspace = wt.parents[2]
    legacy = workspace / repos.LEGACY_REPO_DIR
    sh(workspace, "clone", str(env.bare), str(legacy))
    sh(legacy, "worktree", "add", "-b", branch, str(wt), "origin/HEAD")
    (wt / "private").write_text("old private commit")
    sh(wt, "add", "private")
    sh(wt, "commit", "-qm", "private")
    old_tip = sh(wt, "rev-parse", "HEAD")
    sh(legacy, "worktree", "remove", str(wt))
    repos.issue_dir(env.store, env.op, "tp-legacy", branch)
    refs = repos.resume_checkout(env.settings, env.op, wt, workspace, branch, git_url=str(env.bare),
                                  ref=None, start_from=None)
    assert refs["repo"] == str(wt) and (wt / ".git").is_dir()
    assert sh(wt, "rev-parse", "HEAD") == old_tip
    assert (wt / "private").read_text() == "old private commit"


def test_coauthor_hook_follows_env_and_spares_foreign_hooks(env: SimpleNamespace) -> None:
    repo, _ = checkout(env, "tp-co", "agent/emp-a/eng-1")
    hook = repo / ".git" / "hooks" / "prepare-commit-msg"
    assert hook.read_text() == repos.COAUTHOR_HOOK and os.access(hook, os.X_OK)
    wt = repo
    trailer = "Co-authored-by: Alice <alice@kwork.invalid>"

    def commit(msg: str, **extra: str) -> str:
        (wt / "a.txt").write_text(msg)
        sh(wt, "add", "-A")
        e = {"PATH": os.environ["PATH"], "HOME": str(env.tmp), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID, **extra}
        subprocess.run(["git", "commit", "-q", "-m", msg], cwd=wt, env=e, check=True, capture_output=True)
        return sh(wt, "log", "-1", "--format=%B").strip()

    assert commit("off") == "off"  # 没有环境变量：不动提交信息
    assert commit("on", **{repos.COAUTHOR_ENV: trailer}) == f"on\n\n{trailer}"
    assert commit("again", **{repos.COAUTHOR_ENV: trailer}).count(trailer) == 1
    # 仓库自带的 hook 不覆盖；旧版本的（带标记）会被换成最新的
    hook.write_text("#!/bin/sh\nexit 0\n")
    repos.install_coauthor_hook(env.op, repo)
    assert hook.read_text() == "#!/bin/sh\nexit 0\n"
    hook.write_text(f"#!/bin/sh\n{repos.COAUTHOR_HOOK_MARKER}\nold\n")
    repos.install_coauthor_hook(env.op, repo)
    assert hook.read_text() == repos.COAUTHOR_HOOK
    # hooks 目录被换成链接：不跟着写到别处
    other = env.tmp / "elsewhere"
    other.mkdir()
    (repo / ".git" / "hooks" / "prepare-commit-msg").unlink()
    (repo / ".git" / "hooks").rename(repo / ".git" / "hooks.bak")
    (repo / ".git" / "hooks").symlink_to(other)
    repos.install_coauthor_hook(env.op, repo)
    assert list(other.iterdir()) == []


def test_empty_repository_has_no_base(env: SimpleNamespace) -> None:
    empty_bare = env.tmp / "empty.git"
    sh(env.tmp, "init", "-q", "--bare", str(empty_bare))
    r = prepare(env, workspace="tp-e", git_url=str(empty_bare))
    assert r["base_ref"] is None
    env.bare = empty_bare
    assert code(lambda: checkout(env, "tp-e", "agent/e/t-1")) == "team_repo_empty"


def test_admin_handler_registered_and_maps_errors(env: SimpleNamespace) -> None:
    from awb_common.node_ops import NodeOpsError

    node_ops = SimpleNamespace(extra_handlers={}, settings=SimpleNamespace(data_dir=env.tmp), store=env.store,
                               _operator=lambda params: env.op)
    install_admin_handlers(node_ops)
    handler = node_ops.extra_handlers["team_repo_prepare"]
    assert handler({"user_id": "op1", "workspace": "tp-adm", "git_url": str(env.bare)})["is_git"] is True
    with pytest.raises(NodeOpsError) as info:
        handler({"user_id": "op1", "workspace": "tp-adm2"})
    assert info.value.code == "bad_params"


def test_real_spawn_git_runs_through_git_exec(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """``repos._spawn_git`` 接的是 git_exec 的真 ``_spawn_operator``，只把要 root + bwrap 的那层换成直接起进程。

    其余用例都替换了 ``run_git``，``_spawn_operator`` 改签名时它们照样绿，节点上 Git 项目的工位却全挂。
    """
    import awb_node.git.git_exec as git_exec_mod

    def spawn(settings, operator, cmd, *, cwd, env, include_agent_tools, hide_paths, new_session,
              scoped_root, scoped_git_ro_binds, scoped_team_git_objects, **kw):  # noqa: ANN001
        return subprocess.Popen(cmd, cwd=cwd, env={**env, "PATH": os.environ["PATH"]}, **kw)

    monkeypatch.setattr(git_exec_mod, "spawn_as_operator", spawn)
    monkeypatch.setattr(git_exec_mod, "build_git_env", lambda *_a: {"HOME": str(tmp_path), "GIT_CONFIG_NOSYSTEM": "1"})
    monkeypatch.setattr(repos, "platform_git_scope", lambda *a, **kw: SimpleNamespace(root=tmp_path, home=tmp_path))
    monkeypatch.setattr(git_exec_mod, "discover_term_hide_paths", lambda _op: [])
    sh(tmp_path, "init", "-q", "-b", "main")
    sh(tmp_path, "commit", "-q", "--allow-empty", "-m", "init")
    op = Operator(id="op1", name="op1", display_name="Emp", personal_root=str(tmp_path), created_at="t")

    code, out, err = repos._spawn_git(SimpleNamespace(data_dir=tmp_path), op, ["rev-parse", "--abbrev-ref", "HEAD"], cwd=tmp_path,  # noqa: SLF001
                                      config=[], timeout=10)
    assert (code, out.strip(), err) == (0, "main", "")


@pytest.mark.parametrize("stderr", [
    "Cloning into 'repo'...\nfatal: could not read Username for 'http://192.0.2.222': terminal prompts disabled",
    "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://gitlab.corp/a/b.git/'",
    "remote: You are not allowed to push code to this project.\nfatal: unable to access "
    "'https://gitlab.corp/a/b.git/': The requested URL returned error: 403",
    "git@gitlab.corp: Permission denied (publickey).\nfatal: Could not read from remote repository.",
])
def test_auth_failures_are_told_apart(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, stderr: str) -> None:
    """认证不过（没带令牌、令牌 / 密钥被拒、没推送权限）报 team_repo_auth_failed，推送结果带 reason=auth；别的 git 错照旧。"""
    wt, refs = checkout(env, "tp-auth", "agent/e1/s-1")
    (wt / "x.txt").write_text("x\n")
    sh(wt, "add", "-A")
    sh(wt, "commit", "-q", "-m", "x")
    real = repos.run_git
    monkeypatch.setattr(repos, "run_git", lambda s, o, args, **kw: (128, "", stderr) if args[0] in ("clone", "push")
                        else real(s, o, args, **kw))
    assert code(lambda: prepare(env, workspace="tp-new", git_url="http://192.0.2.222/a/b.git")) == "team_repo_auth_failed"
    pushed = repos.push_issue_branch(env.settings, env.op, wt, "agent/e1/s-1", start_ref=refs["start_ref"], auth=[], git_url=str(env.bare))
    assert pushed["ok"] is False and pushed["reason"] == "auth" and stderr.splitlines()[-1] in pushed["error"]

    monkeypatch.setattr(repos, "run_git", lambda s, o, args, **kw: (128, "", "fatal: repository not found")
                        if args[0] == "clone" else real(s, o, args, **kw))
    assert code(lambda: prepare(env, workspace="tp-gone", git_url="http://192.0.2.222/a/c.git")) == "team_repo_git_failed"


def test_agent_git_carries_the_token_only_to_gitlab(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("awb_common.admin.platform_settings.gitlab_base_url", lambda: "https://gitlab.corp")
    """员工进程里自己跑的 git 也带 GITLAB_TOKEN：两个引擎的环境都有，只发给认作 GitLab 的地址、同一地址一个头；
    没配令牌的员工环境不加任何 git 配置。"""
    from awb_node.session import operator_path
    from awb_node.team.runner import TeamRunner

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None,
                        credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    monkeypatch.setattr(runner, "_claude_options", lambda: {})
    for engine in ("claude", "codex"):
        payload = {"run_id": "r1", "builtin_tools": {"ssh": False, "docs": False}, "engine": engine, "model": "m",
                   "run_token": "t", "gitlab_hosts": ["http://192.0.2.222"],
                   "env": {"GITLAB_TOKEN": "glpat-x", "GITLAB_URL": "http://192.0.2.222/"}}
        env = runner.build_turn_request(SimpleNamespace(), payload, cwd="/w", node_session_id="s", ssh=None).env
        pairs = [(env[f"GIT_CONFIG_KEY_{i}"], env[f"GIT_CONFIG_VALUE_{i}"]) for i in range(int(env["GIT_CONFIG_COUNT"]))]
        # 空间连过的 http://192.0.2.222、员工的 GITLAB_URL（同一地址）、平台设置的 https://gitlab.corp
        assert [k for k, _ in pairs] == ["http.http://192.0.2.222/.extraHeader", "http.https://gitlab.corp/.extraHeader"]
        assert pairs == repos.agent_git_config(payload["env"], payload["gitlab_hosts"])
        assert all(v.startswith("Authorization: Basic ") for _, v in pairs)

        bare = {**payload, "env": {"FOO": "1"}}
        bare.pop("gitlab_hosts")
        env = runner.build_turn_request(SimpleNamespace(), bare, cwd="/w", node_session_id="s", ssh=None).env
        assert not any(k.startswith("GIT_CONFIG") for k in env)


def _runner(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, cp_result: dict | None = None):  # noqa: ANN202
    from awb_node.team.runner import TeamRunner

    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1, data_dir=env.settings.data_dir),
                        store=env.store, ccmgr=None,
                        codex=None, credential="")
    monkeypatch.setattr(runner, "materialize_skills", lambda *a: None)
    monkeypatch.setattr(runner, "apply_disabled_skills", lambda *a: None)
    monkeypatch.setattr(runner.cp, "post", lambda path, body, **k: cp_result or {"instructions": "clone it yourself"})
    return runner


def _git_payload(env: SimpleNamespace, run_id: str, **workspace) -> dict:  # noqa: ANN003
    return {"run_id": run_id, "run_token": f"tok-{run_id}", "gitlab_hosts": [], "env": {},
            "workspace": {"type": "git", "workspace": "tp-od", "git_url": str(env.bare), "ref": "",
                          "branch": "agent/e1/s-1", **workspace}}


def test_git_project_starts_empty_and_checks_out_on_demand(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    """照 Multica：开工不联网、工作目录是空的；员工 repo_checkout 本项目仓库时才克隆、在工作目录开任务分支；
    下一次运行接着用这份（不联网），收尾据 repo 提交、推送；别的仓库照控制面的说明自己 clone。"""
    from awb_node.team.runner import RunExecution

    runner = _runner(env, monkeypatch)
    payload = _git_payload(env, "r1")
    prepared = runner.prepare_workspace(env.op, payload)
    cwd = Path(prepared["cwd"])
    assert cwd.is_dir() and not any(cwd.iterdir()) and "repo" not in prepared
    assert env.calls == []  # 没碰 git

    execution = RunExecution(runner, payload)
    execution.op, execution.prepared = env.op, prepared
    runner.executions[execution.run_id] = execution
    # 别的仓库：照控制面的说明
    other = runner.proxy_tool({"token": "tok-r1", "name": "repo_checkout", "args": {"url": "https://x.example/y.git"}})
    assert other == {"instructions": "clone it yourself"}
    # 别人的令牌：不动这次运行的工位
    assert runner.proxy_tool({"token": "tok-zz", "name": "repo_checkout", "args": {"url": str(env.bare)}}) \
        == {"instructions": "clone it yourself"}
    assert env.calls == []

    got = runner.proxy_tool({"token": "tok-r1", "name": "repo_checkout", "args": {"url": str(env.bare) + "/"}})
    assert got["path"] == str(cwd) and got["branch"] == "agent/e1/s-1"
    assert (cwd / "a.txt").read_text() == "one\n" and sh(cwd, "rev-parse", "--abbrev-ref", "HEAD") == "agent/e1/s-1"
    assert prepared["repo"] == str(cwd) and prepared["start_ref"] == sh(env.src, "rev-parse", "HEAD")
    # 再调一次接着用
    assert runner.proxy_tool({"token": "tok-r1", "name": "repo_checkout", "args": {"url": str(env.bare)}})["path"] == str(cwd)

    env.calls.clear()
    again = runner.prepare_workspace(env.op, _git_payload(env, "r2"))
    assert again["cwd"] == str(cwd) and again["repo"] == prepared["repo"] and again["start_ref"] == prepared["start_ref"]
    assert not any(c[0][0] in ("clone", "fetch") for c in env.calls)


def test_checkout_refuses_a_working_directory_with_files_and_explains_auth(
        env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    """工作目录里先有了文件：说清要挪走；GitLab 不认：报错里说清令牌在员工环境变量 GITLAB_TOKEN。"""
    from awb_node.team.runner import CPError, RunExecution

    runner = _runner(env, monkeypatch)
    payload = _git_payload(env, "r1")
    prepared = runner.prepare_workspace(env.op, payload)
    execution = RunExecution(runner, payload)
    execution.op, execution.prepared = env.op, prepared
    runner.executions[execution.run_id] = execution

    (Path(prepared["cwd"]) / "notes.md").write_text("x")
    with pytest.raises(CPError) as info:
        runner.proxy_tool({"token": "tok-r1", "name": "repo_checkout", "args": {"url": str(env.bare)}})
    assert info.value.code == "team_repo_worktree_conflict" and "move them out" in str(info.value)
    (Path(prepared["cwd"]) / "notes.md").unlink()

    real = repos.run_git
    monkeypatch.setattr(repos, "run_git", lambda s, o, args, **kw: (
        (128, "", "fatal: could not read Username for 'http://192.0.2.222': terminal prompts disabled")
        if args[0] in ("clone", "fetch") else real(s, o, args, **kw)))
    with pytest.raises(CPError) as info:
        runner.proxy_tool({"token": "tok-r1", "name": "repo_checkout", "args": {"url": str(env.bare)}})
    assert info.value.code == "team_repo_auth_failed" and info.value.status == 422
    assert "could not read Username" in str(info.value) and "GITLAB_TOKEN" in str(info.value)


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0, reason="root 写入后交给 operator 的属主只能以 root 验")
def test_root_created_issue_dir_is_operator_owned_and_writable(tmp_path: Path) -> None:
    """开工时节点（root）建的空工作目录 worktrees/<员工>/<任务>：每一级都归 operator、0700，operator 能在里面写。"""
    uid = gid = 54321
    root = tmp_path / "op1"
    (root / "workspaces").mkdir(parents=True)
    for p in (tmp_path, root, root / "workspaces"):
        os.chown(p, uid, gid)
    op = Operator(id="op1", name="user_emp", display_name="Emp", personal_root=str(root), created_at="t",
                  unix_uid=uid, unix_gid=gid)
    path = repos.issue_dir(FakeStore(), op, "tp-own", "agent/e1/s-1")
    for p in (path.parent.parent, path.parent, path):
        st = p.stat()
        assert (st.st_uid, st.st_gid, st.st_mode & 0o777) == (uid, gid, 0o700), p

    def as_operator() -> None:
        os.setgid(gid)
        os.setuid(uid)

    r = subprocess.run(["sh", "-c", "touch f && rm f"], cwd=path, preexec_fn=as_operator, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
