"""第 28 项：数字员工工位的 worktree / scratch 工作区与产物回收（节点 gc.py）+ 控制面 gc-check 接口。

节点侧用临时目录模拟工位：``repos.run_git`` 换成直接跑 git（真实路径经 spawn_as_operator），控制面换成假客户端。
时间一律用 ``run_once(now=...)`` 往后拨，不改文件 mtime。
"""

from __future__ import annotations

import os
import subprocess
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common.store.types import Operator
from awb_cp.team import models as tm
from awb_cp.team.core import iso
from awb_node.team import gc, repos
from team_harness import TeamHarness

H = 3600.0
GIT_ID = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x"}


def test_private_git_chat_gc_tracks_workspace_root(tmp_path: Path) -> None:
    operator = SimpleNamespace(personal_root=str(tmp_path))
    spec = {"type": "git", "workspace": "team-chat-private-tp-project-resource", "branch": "agent/e1/chat"}
    payload = {"chat_id": "tchat_private", "workspace": spec}
    assert gc.task_dir(operator, payload) == tmp_path / "workspaces" / spec["workspace"]


def sh(cwd: Path, *args: str) -> str:
    env = {"PATH": os.environ["PATH"], "HOME": str(cwd), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID}
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


def ago(seconds: float, now: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - seconds))


class FakeCP:
    def __init__(self) -> None:
        self.issues: dict[str, object] = {}
        self.goals: dict[str, object] = {}
        self.chats: dict[str, object] = {}
        self.fail = False
        self.calls: list[dict] = []

    def post(self, path: str, body: dict) -> dict:
        assert path == "/node/v1/gc/check"
        self.calls.append(body)
        if self.fail:
            raise OSError("cp down")
        pick = lambda src, ids: {i: src[i] for i in ids if i in src} | {i: None for i in ids if i not in src}  # noqa: E731
        return {"issues": pick(self.issues, body["issue_ids"]), "goals": pick(self.goals, body["goal_ids"]),
                "chats": pick(self.chats, body["chat_ids"])}


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    for key in [k for k in os.environ if k.startswith("AWB_TEAM_GC")]:
        monkeypatch.delenv(key)

    def fake_run(settings, operator, args, *, cwd, config, timeout, executable="git", stdin=b"", **kwargs):  # noqa: ANN001
        e = repos.with_git_config({"PATH": os.environ["PATH"], "HOME": str(tmp_path), "GIT_CONFIG_NOSYSTEM": "1",
                                   **GIT_ID}, config)
        p = subprocess.run([executable, *args], cwd=cwd, env=e, capture_output=True, text=True, timeout=timeout,
                           input=stdin.decode())
        return p.returncode, p.stdout, p.stderr

    monkeypatch.setattr(repos, "run_git", fake_run)
    def fake_scope(settings, operator, cwd, *, transport=False):
        state = Path(settings.data_dir) / "fake-transport"
        state.mkdir(parents=True, exist_ok=True)
        return SimpleNamespace(state=state)
    monkeypatch.setattr(repos, "platform_git_scope", fake_scope)
    op = Operator(id="op1", name="user_emp", display_name="Emp", personal_root=str(tmp_path / "op1"), created_at="t")
    human = Operator(id="op2", name="user_bob", display_name="Bob", personal_root=str(tmp_path / "op2"), created_at="t")
    root = tmp_path / "op1" / "workspaces"
    root.mkdir(parents=True)
    (tmp_path / "op2" / "workspaces").mkdir(parents=True)
    store = SimpleNamespace(get_operator=lambda op_id: {"op1": op, "op2": human}.get(op_id))
    cp = FakeCP()
    settings = SimpleNamespace(data_dir=tmp_path / "data")
    settings.data_dir.mkdir()
    return SimpleNamespace(tmp=tmp_path, op=op, human=human, root=root, store=store, cp=cp, settings=settings,
                           make=lambda: gc.TeamGC(settings=settings, store=store, cp=cp))


def payload(ws: str, *, run_id: str = "run_000000000001", **kw) -> dict:
    spec = {"type": kw.pop("type", "scratch"), "workspace": ws, **({"branch": kw.pop("branch")} if "branch" in kw else {})}
    return {"run_id": run_id, "space_id": "tsp", "employee": {"user_id": "user_emp"}, "workspace": spec, **kw}


def run_task(g: gc.TeamGC, op: Operator, p: dict, *, files: dict[str, str] | None = None) -> Path:
    """模拟一次运行：登记在用 + 写元数据 → 往目录里写东西 → 结束补完成时间。"""
    path = g.enter(op, p)
    Path(path).mkdir(parents=True, exist_ok=True)
    for rel, text in (files or {}).items():
        (Path(path) / rel).parent.mkdir(parents=True, exist_ok=True)
        (Path(path) / rel).write_text(text)
    g.leave(op, p, path)
    return Path(path)


# ---------------------------------------------------------------------------
# 任务：done / cancelled 满 24 小时整个删；运行结束满 12 小时只删产物
# ---------------------------------------------------------------------------


def test_done_issue_past_ttl_removes_scratch_workspace(env: SimpleNamespace) -> None:
    g = env.make()
    d = run_task(g, env.op, payload("team-s-1", issue_id="iss1"), files={"a.txt": "x", "node_modules/x/i.js": "y"})
    now = time.time()
    env.cp.issues["iss1"] = {"status": "done", "category": "done", "updated_at": ago(23 * H, now)}
    assert g.run_once(now)["cleaned"] == 0 and d.exists()
    env.cp.issues["iss1"]["updated_at"] = ago(25 * H, now)
    stats = g.run_once(now)
    assert stats["cleaned"] == 1 and not d.exists()
    assert list((env.root / gc.TRASH_DIR).iterdir()) == [], "回收目录里不该留东西"
    assert list((env.settings.data_dir / gc.META_DIR / "op1").glob("*.json")) == [], "元数据没跟着删"


def test_custom_closed_category_counts_as_terminal_and_cancelled_too(env: SimpleNamespace) -> None:
    g = env.make()
    a = run_task(g, env.op, payload("team-s-2", issue_id="iss2"))
    b = run_task(g, env.op, payload("team-s-3", issue_id="iss3", run_id="run_000000000003"))
    now = time.time()
    env.cp.issues["iss2"] = {"status": "cancelled", "category": "closed", "updated_at": ago(30 * H, now)}
    # 没有分类时退回内置状态：in_review 不是终态
    env.cp.issues["iss3"] = {"status": "in_review", "category": None, "updated_at": ago(30 * H, now)}
    g.run_once(now)
    assert not a.exists() and b.exists()


def test_open_issue_drops_only_artifacts_after_12h(env: SimpleNamespace) -> None:
    g = env.make()
    d = run_task(g, env.op, payload("team-s-4", issue_id="iss4"),
                 files={"src/a.ts": "x", "node_modules/p/i.js": "y", "web/.next/b": "z", "pkg/.turbo/c": "w",
                        "dist/keep.js": "k"})
    env.cp.issues["iss4"] = {"status": "in_progress", "category": "started", "updated_at": ago(0, time.time())}
    assert g.run_once(time.time() + 11 * H)["artifacts_removed"] == 0
    stats = g.run_once(time.time() + 13 * H)
    assert stats["artifacts_removed"] == 3 and stats["cleaned"] == 0
    assert not (d / "node_modules").exists() and not (d / "web/.next").exists() and not (d / "pkg/.turbo").exists()
    assert (d / "src/a.ts").exists() and (d / "dist/keep.js").exists()


def test_artifact_ttl_zero_and_custom_patterns(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AWB_TEAM_GC_ARTIFACT_PATTERNS", "dist, build ,bad/x")
    g = env.make()
    assert g.patterns == ("dist", "build")
    d = run_task(g, env.op, payload("team-s-5", issue_id="iss5"), files={"dist/a": "1", "node_modules/b": "2"})
    env.cp.issues["iss5"] = {"status": "todo", "category": "unstarted", "updated_at": ago(0, time.time())}
    g.run_once(time.time() + 13 * H)
    assert not (d / "dist").exists() and (d / "node_modules").exists()

    monkeypatch.setenv("AWB_TEAM_GC_ARTIFACT_TTL", "0")
    g2 = env.make()
    (d / "dist").mkdir()
    g2.run_once(time.time() + 100 * H)
    assert (d / "dist").exists()


# ---------------------------------------------------------------------------
# 孤儿：没有元数据 / gc-check 返回 null → 72 小时；问不到不动
# ---------------------------------------------------------------------------


def test_orphans_without_meta_after_72h_only_inside_managed_layout(env: SimpleNamespace) -> None:
    g = env.make()
    run_task(g, env.op, payload("team-s-6", issue_id="iss6"))  # 让 op1 成为受管 operator
    env.cp.issues["iss6"] = {"status": "todo", "category": "unstarted", "updated_at": ago(0, time.time())}
    orphan = env.root / "team-s-99"
    orphan.mkdir()
    wt_orphan = env.root / "tp-a-b" / "worktrees" / "eve" / "s-98"
    wt_orphan.mkdir(parents=True)
    keep = [env.root / "my-own-ws", env.root / "tp-a-b" / "repo", env.root / "tp-up"]
    for k in keep:
        k.mkdir(parents=True, exist_ok=True)
    human_ws = env.tmp / "op2" / "workspaces" / "team-solo"
    human_ws.mkdir()
    assert g.run_once(time.time() + 71 * H)["orphaned"] == 0
    stats = g.run_once(time.time() + 73 * H)
    assert stats["orphaned"] == 2 and not orphan.exists() and not wt_orphan.exists()
    assert all(k.exists() for k in keep), "项目目录 / 非 team 目录不该动"
    assert human_ws.exists(), "没有元数据目录的 operator（真人）不该被扫"
    assert (env.root / "team-s-6").exists()


def test_gc_check_null_waits_orphan_ttl_and_failure_touches_nothing(env: SimpleNamespace) -> None:
    g = env.make()
    d = run_task(g, env.op, payload("team-s-7", issue_id="gone"))
    assert g.run_once(time.time() + 71 * H)["orphaned"] == 0 and d.exists()
    env.cp.fail = True
    assert g.run_once(time.time() + 1000 * H)["orphaned"] == 0 and d.exists(), "问不到控制面时不能删"
    env.cp.fail = False
    assert g.run_once(time.time() + 73 * H)["orphaned"] == 1 and not d.exists()


# ---------------------------------------------------------------------------
# 对话、目标、其余运行
# ---------------------------------------------------------------------------


def test_chat_deleted_now_archived_after_ttl_active_never(env: SimpleNamespace) -> None:
    g = env.make()
    now = time.time()
    deleted = run_task(g, env.op, payload("team-chat-aaa", chat_id="c_del"))
    active = run_task(g, env.op, payload("team-chat-bbb", chat_id="c_act", run_id="run_000000000002"))
    archived = run_task(g, env.op, payload("team-chat-ccc", chat_id="c_arc", run_id="run_000000000003"),
                        files={"node_modules/x": "1"})
    env.cp.chats.update(c_act={"status": "active", "updated_at": ago(1000 * H, now)},
                        c_arc={"status": "archived", "updated_at": ago(23 * H, now)})
    g.run_once(now)
    assert not deleted.exists() and active.exists()
    assert archived.exists() and (archived / "node_modules").exists()
    env.cp.chats["c_arc"]["status"] = "active"
    g.run_once(now + 100 * H)
    assert (archived / "node_modules").exists(), "进行中的对话不按运行结束时间删产物（照 Multica）"
    env.cp.chats["c_arc"] = {"status": "archived", "updated_at": ago(25 * H, now)}
    g.run_once(now)
    assert not archived.exists() and active.exists()


def test_goal_workspace_follows_goal_status(env: SimpleNamespace) -> None:
    g = env.make()
    now = time.time()
    d = run_task(g, env.op, payload("team-goal-abc", kind="goal", goal_id="g1"))
    env.cp.goals["g1"] = {"status": "active", "updated_at": ago(100 * H, now)}
    g.run_once(now)
    assert d.exists()
    env.cp.goals["g1"] = {"status": "achieved", "updated_at": ago(25 * H, now)}
    g.run_once(now)
    assert not d.exists()
    # 控制面领取包还没带 goal_id 时：按没有 id 走孤儿 TTL
    d2 = run_task(g, env.op, payload("team-goal-def", kind="goal", run_id="run_000000000009"))
    assert g.run_once(now + 71 * H)["orphaned"] == 0 and d2.exists()
    assert g.run_once(now + 73 * H)["orphaned"] == 1 and not d2.exists()


def test_one_off_run_workspace_cleaned_once_finished(env: SimpleNamespace) -> None:
    g = env.make()
    p = payload("team-run-000000000001", kind="autopilot")
    path = g.enter(env.op, p)
    Path(path).mkdir()
    assert g.run_once()["cleaned"] == 0, "运行中不能删"
    g.leave(env.op, p, path)
    assert g.run_once()["cleaned"] == 1 and not Path(path).exists()


# ---------------------------------------------------------------------------
# 保护：在用不删、先改名后删、dry-run、符号链接
# ---------------------------------------------------------------------------


def test_active_dir_is_never_touched_and_new_run_waits_for_delete(env: SimpleNamespace,
                                                                   monkeypatch: pytest.MonkeyPatch) -> None:
    g = env.make()
    p = payload("team-s-10", issue_id="iss10")
    d = run_task(g, env.op, p)
    now = time.time()
    env.cp.issues["iss10"] = {"status": "done", "category": "done", "updated_at": ago(48 * H, now)}
    g.mark_active(str(d))
    assert g.run_once(now)["cleaned"] == 0 and d.exists()
    g.unmark_active(str(d))

    # 删的过程中新运行进来：等删完才登记在用
    entered = threading.Event()
    real_rmtree = gc.shutil.rmtree

    def slow_rmtree(*a, **kw):  # noqa: ANN002, ANN003
        threading.Thread(target=lambda: (g.mark_active(str(d)), entered.set()), daemon=True).start()
        assert not entered.wait(0.3), "回收占着目录时新运行不该进来"
        return real_rmtree(*a, **kw)

    monkeypatch.setattr(gc.shutil, "rmtree", slow_rmtree)
    assert g.run_once(now)["cleaned"] == 1
    assert entered.wait(2) and g.is_active(str(d))


def test_renames_into_trash_before_delete_and_next_cycle_finishes(env: SimpleNamespace,
                                                                  monkeypatch: pytest.MonkeyPatch) -> None:
    g = env.make()
    d = run_task(g, env.op, payload("team-s-11", issue_id="iss11"), files={"f": "x"})
    now = time.time()
    env.cp.issues["iss11"] = {"status": "done", "category": "done", "updated_at": ago(48 * H, now)}
    seen: list[str] = []

    def crash(name, *, dir_fd=None):  # noqa: ANN001
        seen.append(name)
        raise OSError("node died mid-delete")

    monkeypatch.setattr(gc.shutil, "rmtree", crash)
    g.run_once(now)
    assert not d.exists(), "删之前要先改名挪走"
    trash = env.root / gc.TRASH_DIR
    assert [p.name for p in trash.iterdir()] == seen and seen[0].endswith("-team-s-11")
    monkeypatch.undo()
    g.run_once(now)
    assert list(trash.iterdir()) == []


def test_dry_run_only_logs(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AWB_TEAM_GC_DRY_RUN", "1")
    g = env.make()
    d = run_task(g, env.op, payload("team-s-12", issue_id="iss12"), files={"node_modules/a": "1"})
    o = env.root / "team-orphan"
    o.mkdir()
    now = time.time()
    env.cp.issues["iss12"] = {"status": "done", "category": "done", "updated_at": ago(48 * H, now)}
    stats = g.run_once(now + 100 * H)
    assert stats["would_clean"] == 1 and stats["would_orphan"] == 1 and stats["cleaned"] == 0
    assert d.exists() and (d / "node_modules").exists() and o.exists()


def test_symlinks_are_never_followed(env: SimpleNamespace) -> None:
    g = env.make()
    outside = env.tmp / "outside"
    (outside / "node_modules").mkdir(parents=True)
    (outside / "node_modules" / "precious").write_text("x")
    d = run_task(g, env.op, payload("team-s-13", issue_id="iss13"))
    (d / "node_modules").symlink_to(outside / "node_modules")
    (d / "linkdir").symlink_to(outside)
    (env.root / "team-evil").symlink_to(outside)
    (env.root / "tp-x" / "worktrees").mkdir(parents=True)
    (env.root / "tp-x" / "worktrees" / "eve").symlink_to(outside)
    env.cp.issues["iss13"] = {"status": "todo", "category": "unstarted", "updated_at": ago(0, time.time())}
    g.run_once(time.time() + 1000 * H)
    assert (outside / "node_modules" / "precious").exists() and outside.exists()
    assert (env.root / "team-evil").is_symlink()

    # 改名时路径里有一段被换成了符号链接：拒绝，不出工作区根
    with pytest.raises(gc.GCRefused):
        g._detach(env.op, env.root, "team-evil")  # noqa: SLF001
    with pytest.raises(OSError):
        g._detach(env.op, env.root, "tp-x/worktrees/eve/node_modules")  # noqa: SLF001
    assert (outside / "node_modules" / "precious").exists()


def test_meta_lives_outside_workspace_and_only_for_managed_dirs(env: SimpleNamespace) -> None:
    g = env.make()
    d = run_task(g, env.op, payload("team-s-14", issue_id="iss14"))
    assert sorted(p.name for p in d.iterdir()) == [], "元数据不该写进工位"
    metas = g._load_metas("op1")  # noqa: SLF001
    assert metas["team-s-14"]["kind"] == "issue" and metas["team-s-14"]["completed_at"]
    run_task(g, env.op, payload("tp-up", type="shared", run_id="run_000000000005"))
    run_task(g, env.op, payload("tp-ssh", type="ssh", run_id="run_000000000006"))
    assert set(g._load_metas("op1")) == {"team-s-14"}  # noqa: SLF001


def test_env_switches(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    g = env.make()
    assert (g.interval, g.ttl, g.orphan_ttl, g.artifact_ttl) == (2 * H, 24 * H, 72 * H, 12 * H)
    assert g.patterns == ("node_modules", ".next", ".turbo") and g.enabled and not g.dry_run
    monkeypatch.setenv("AWB_TEAM_GC_INTERVAL", "30s")
    monkeypatch.setenv("AWB_TEAM_GC_TTL", "15m")
    monkeypatch.setenv("AWB_TEAM_GC_ORPHAN_TTL", "3d")
    monkeypatch.setenv("AWB_TEAM_GC_ARTIFACT_TTL", "90")
    monkeypatch.setenv("AWB_TEAM_GC", "0")
    g = env.make()
    assert (g.interval, g.ttl, g.orphan_ttl, g.artifact_ttl) == (30, 900, 3 * 86400, 90) and not g.enabled
    g.start()
    assert g._thread is None  # noqa: SLF001


# ---------------------------------------------------------------------------
# Git 项目：worktree + agent/<员工>/<任务> 分支
# ---------------------------------------------------------------------------


def test_done_issue_checkout_and_its_git_metadata_removed(env: SimpleNamespace) -> None:
    src = env.tmp / "src"
    src.mkdir()
    sh(src, "init", "-q", "-b", "main")
    (src / "a.txt").write_text("one\n")
    (src / "web").mkdir()
    (src / "web" / "node_modules").mkdir()
    (src / "web" / "node_modules" / "vendored.js").write_text("tracked\n")
    sh(src, "add", "-A")
    sh(src, "commit", "-q", "-m", "init")
    workspaces = {}
    def create_workspace(op, name):  # noqa: ANN001, ANN202
        path = env.root / name
        path.mkdir()
        workspace = SimpleNamespace(path=str(path))
        workspaces[name] = workspace
        return workspace
    store = SimpleNamespace(get_workspace=lambda op, name: workspaces.get(name), create_workspace=create_workspace)
    g = env.make()
    paths = {}
    for n, issue in ((1, "iss1"), (2, "iss2")):
        p = payload("tp-a-b", type="git", branch=f"agent/eve/s-{n}", issue_id=issue, run_id=f"run_00000000000{n}")
        path = g.enter(env.op, p)
        branch = f"agent/eve/s-{n}"
        checkout = repos.issue_dir(store, env.op, "tp-a-b", branch)
        repos.checkout(env.settings, env.op, checkout, branch, git_url=str(src), ref=None, start_from=None, env={},
                       gitlab_hosts=[])
        (Path(path) / "node_modules").mkdir()
        (Path(path) / "work.txt").write_text("agent work\n")
        sh(Path(path), "add", "work.txt")
        sh(Path(path), "commit", "-q", "-m", "work")
        g.leave(env.op, p, path)
        paths[issue] = Path(path)
    assert paths["iss1"] == env.root / "tp-a-b" / "worktrees" / "eve" / "s-1"
    now = time.time()
    env.cp.issues["iss1"] = {"status": "done", "category": "done", "updated_at": ago(25 * H, now)}
    env.cp.issues["iss2"] = {"status": "in_review", "category": "started", "updated_at": ago(0, now)}
    stats = g.run_once(now + 13 * H)
    assert stats["cleaned"] == 1
    assert not paths["iss1"].exists()
    assert (paths["iss2"] / ".git").is_dir()
    assert sh(paths["iss2"], "branch", "--show-current") == "agent/eve/s-2"
    # 还开着的任务只删未跟踪的产物；被 Git 跟踪的同名目录留着
    assert not (paths["iss2"] / "node_modules").exists()
    assert (paths["iss2"] / "web" / "node_modules" / "vendored.js").exists()
    assert (paths["iss2"] / "work.txt").exists()


def test_gc_preserves_unmigrated_commit_without_a_worktree(env: SimpleNamespace) -> None:
    legacy = env.root / "tp-c-d" / repos.LEGACY_REPO_DIR
    legacy.mkdir(parents=True)
    sh(legacy, "init", "-q", "-b", "main")
    sh(legacy, "commit", "-q", "--allow-empty", "-m", "init")
    sh(legacy, "branch", "agent/eve/s-5")
    env.make().run_once()
    assert "agent/eve/s-5" in sh(legacy, "branch", "--list", "agent/*")


# ---------------------------------------------------------------------------
# 控制面：POST /team/node/v1/gc/check
# ---------------------------------------------------------------------------


def _cp_setup(h: TeamHarness) -> SimpleNamespace:
    alice = h.add_user("alice")
    emp = h.store.create_user(username="emp-gc", password="x", kind="ai")
    h.store.assign_user(emp["id"], h.default_node["id"])
    now = iso()
    with h.ctx.session() as s:
        for sid in ("tsp", "tsp2"):
            s.add(tm.TeamSpace(id=sid, name=sid, slug=sid, issue_prefix=sid.upper(), settings_json={},
                               created_by=alice["id"], created_at=now, updated_at=now))
        s.add(tm.TeamEmployee(user_id=emp["id"], space_id="tsp", owner_id=alice["id"], name="Eve", engine="codex",
                              model="m", access="space", starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=now, updated_at=now))
        s.add(tm.TeamStatus(id="tst_x", space_id="tsp", key="shipped", name="Shipped", description="",
                            category="done", color="#000", is_system=False, position=9.0, created_at=now, updated_at=now))
        for iid, sid, status in (("i1", "tsp", "shipped"), ("i2", "tsp", "in_progress"), ("i3", "tsp2", "done")):
            s.add(tm.TeamIssue(id=iid, space_id=sid, number=int(iid[1]), title="T", status=status, priority="none",
                               creator_type="member", creator_id=alice["id"], properties_json={}, last_activity_at=now,
                               created_at=now, updated_at=now))
        for gid, sid in (("g1", "tsp"), ("g2", "tsp2")):
            s.add(tm.TeamGoal(id=gid, space_id=sid, title="G", status="achieved", owner_type="employee",
                              owner_id=emp["id"], proposer_id=alice["id"], created_by_id=alice["id"],
                              created_at=now, updated_at=now))
        s.add(tm.TeamChat(id="c1", space_id="tsp", employee_id=emp["id"], user_id=alice["id"], status="archived",
                          created_at=now, updated_at=now))
    return SimpleNamespace(alice=alice, emp=emp, now=now)


def test_gc_check_scoped_to_node_spaces() -> None:
    h = TeamHarness()
    x = _cp_setup(h)
    r = h.client.post("/team/node/v1/gc/check", headers=h.default_node["headers"],
                      json={"issue_ids": ["i1", "i2", "i3", "nope"], "goal_ids": ["g1", "g2"], "chat_ids": ["c1", "c9"]})
    assert r.status_code == 200, r.text
    out = r.json()["result"]
    assert out["issues"]["i1"] == {"status": "done", "category": "done", "updated_at": x.now}, "自定义状态折回内置"
    assert out["issues"]["i2"]["status"] == "in_progress" and out["issues"]["i2"]["category"] == "started"
    assert out["issues"]["i3"] is None and out["issues"]["nope"] is None, "别的团队空间的要和不存在一样"
    assert out["goals"] == {"g1": {"status": "achieved", "updated_at": x.now}, "g2": None}
    assert out["chats"] == {"c1": {"status": "archived", "updated_at": x.now}, "c9": None}

    other = h.add_node("node-other")
    r = h.client.post("/team/node/v1/gc/check", headers=other["headers"], json={"issue_ids": ["i1"]})
    assert r.json()["result"] == {"issues": {"i1": None}, "goals": {}, "chats": {}}, "别的节点什么都看不到"


def test_gc_check_auth_and_limits() -> None:
    h = TeamHarness()
    _cp_setup(h)
    bad = {"Authorization": "Bearer nope", "X-Node-Id": h.default_node["id"]}
    assert h.client.post("/team/node/v1/gc/check", headers=bad, json={"issue_ids": ["i1"]}).status_code == 401
    r = h.client.post("/team/node/v1/gc/check", headers=h.default_node["headers"],
                      json={"issue_ids": [f"i{n}" for n in range(501)]})
    assert r.status_code == 400 and r.json()["code"] == "bad_params"
    r = h.client.post("/team/node/v1/gc/check", headers=h.default_node["headers"], json={"issue_ids": "i1"})
    assert r.status_code == 400


# ---------------------------------------------------------------------------
# runner 接线
# ---------------------------------------------------------------------------


def test_runner_recreates_reclaimed_scratch_and_task_dir_matches_worktree_path(env: SimpleNamespace) -> None:
    from awb_common.store.types import Workspace
    from awb_node.team.runner import TeamRunner

    path = env.root / "team-s-20"
    row = Workspace("ws_1", "op1", "team-s-20", str(path), "t")
    store = SimpleNamespace(get_workspace=lambda op, name: row, create_workspace=None)
    runner = TeamRunner(resources=lambda: None, settings=env.settings, store=store, ccmgr=None, codex=None, credential="")
    runner.materialize_skills = runner.apply_disabled_skills = lambda *a: None
    out = runner.prepare_workspace(env.op, payload("team-s-20", issue_id="iss20"))
    assert out["cwd"] == str(path) and path.is_dir(), "回收后再跑同一任务要把目录建回来"

    p = payload("tp-a-b", type="git", branch="agent/eve/s-21")
    assert gc.task_dir(env.op, p) == repos.checkout_path(env.root / "tp-a-b", "agent/eve/s-21")
    assert gc.task_dir(env.op, {"run_id": "run_abcdefabcdef123456", "workspace": {}}) == env.root / "team-run-abcdef123456"


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0, reason="root 写入后交给 operator 的属主只能以 root 验")
def test_root_created_trash_and_recreated_scratch_are_operator_owned(env: SimpleNamespace) -> None:
    from awb_common.store.types import Workspace
    from awb_node.team.runner import TeamRunner

    uid = gid = 54321
    op = Operator(id="op1", name="user_emp", display_name="Emp", personal_root=env.op.personal_root, created_at="t",
                  unix_uid=uid, unix_gid=gid)
    for p in (env.tmp, Path(op.personal_root), env.root):
        os.chown(p, uid, gid)
    env.store.get_operator = lambda op_id: op if op_id == op.id else None
    g = env.make()
    d = run_task(g, op, payload("team-s-30", kind="autopilot"))
    g.run_once()
    assert not d.exists()
    trash = env.root / gc.TRASH_DIR
    st = trash.stat()
    assert (st.st_uid, st.st_gid, st.st_mode & 0o777) == (uid, gid, 0o700)

    row = Workspace("ws_1", "op1", "team-s-30", str(d), "t")
    runner = TeamRunner(resources=lambda: None, settings=env.settings, store=SimpleNamespace(get_workspace=lambda o, n: row), ccmgr=None,
                        codex=None, credential="")
    runner._workspace(op, "team-s-30")  # noqa: SLF001
    st = d.stat()
    assert (st.st_uid, st.st_gid, st.st_mode & 0o777) == (uid, gid, 0o700)

    def as_operator() -> None:
        os.setgid(gid)
        os.setuid(uid)

    r = subprocess.run(["sh", "-c", "touch f && ls ../.team-gc-trash"], cwd=d, preexec_fn=as_operator,
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
