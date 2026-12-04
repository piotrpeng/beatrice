"""空间清理的判定与执行：保护名单、清理项目、重新判定、占用跳过、节点数据目录、目录统计缓存。

执行脚本用裸 ``sh`` 代替沙箱跑（和 test_operator_fs 一样）；真沙箱里的属主由 lab 用例 C-32 核对。
"""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common import space
from awb_common.node_ops import NodeOpsError
from awb_common.quota import disk as quota
from awb_common.store.types import Operator
from awb_node.space_ops import SpaceOps

pytestmark = pytest.mark.skipif(os.name == "nt", reason="执行脚本是 POSIX sh")

DAY = 86400.0
NOW = time.time()


def _spawn(argv: list[str]) -> subprocess.Popen:
    return subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def _write(root: Path, rel: str, data: str = "x", *, age_days: float = 0) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data)
    if age_days:
        stamp = NOW - age_days * DAY
        os.utime(path, (stamp, stamp))
    return path


def _age_dir(path: Path, age_days: float) -> None:
    stamp = NOW - age_days * DAY
    for dirpath, dirnames, filenames in os.walk(path):
        for name in filenames:
            os.utime(os.path.join(dirpath, name), (stamp, stamp))
    for dirpath, dirnames, filenames in sorted(os.walk(path), key=lambda t: -len(t[0])):
        os.utime(dirpath, (stamp, stamp))


@pytest.fixture
def env(tmp_path: Path):
    root = tmp_path / "operators" / "alice"
    (root / "home").mkdir(parents=True)
    (root / "workspaces").mkdir()
    op = Operator(id="u1", name="alice", display_name="Alice", personal_root=str(root), created_at="", unix_uid=os.getuid())
    proc = tmp_path / "proc"
    proc.mkdir()
    node_ops = SimpleNamespace(
        settings=SimpleNamespace(data_dir=tmp_path),
        store=SimpleNamespace(list_operators=lambda: [op]),
        _operator=lambda params: op,
    )
    ops = SpaceOps(node_ops, spawn_for=lambda _op: _spawn, proc_root=str(proc), now=lambda: NOW)
    return SimpleNamespace(root=root, op=op, ops=ops, proc=proc, tmp=tmp_path)


# ---------------------------------------------------------------------------
# 保护名单、路径校验、类别
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("rel", "reason"), [
    ("", "root"), ("home", "root"), ("workspaces", "root"),
    ("state", "session"), ("state/x", "session"), ("home/.xdt-server", "session"),
    ("home/.xdt-server/v1/claude-home/projects/p/s.jsonl", "session"), ("home/.xdt-server/v1/codex-home/sessions", "session"),
    ("home/.ssh/id_rsa", "credential"), ("home/.config/gh/hosts.yml", "credential"),
    ("home/.config", "contains"), ("home/.docker", "contains"),
    ("home/.codex", "agent_config"), ("home/.agents/skills/x", "agent_config"), ("home/plugins/p/.claude", "agent_config"),
])
def test_protected(rel: str, reason: str) -> None:
    assert space.protect_reason(rel) == reason


@pytest.mark.parametrize("rel", [
    "home/tmp", "home/tmp/a", "home/.npm/_cacache", "workspaces/demo/node_modules", "home/film",
    # 工作区里的 .claude / .agents 是项目文件；工作区根目录勾了是清空里面
    "workspaces/demo", "workspaces/demo/.claude", "workspaces/demo/sub/.agents/x",
])
def test_not_protected(rel: str) -> None:
    assert not space.is_protected(rel)


@pytest.mark.parametrize("raw", ["/etc/passwd", "home/../../etc", "home/./x", "a\nb", "a\\b"])
def test_invalid_paths_rejected(raw: str) -> None:
    with pytest.raises(space.SpaceError) as exc:
        space.normalize_rel(raw)
    assert exc.value.code == "space_path_invalid"


def test_tags() -> None:
    assert space.tag_of("home/.xdt-server") == "protected"
    assert space.tag_of("workspaces/demo") == "workspace"
    assert space.tag_of("home/tmp") == "tmp"
    assert space.tag_of("home/.cache/pip") == "cache"
    assert space.tag_of("workspaces/demo/web/node_modules") == "regenerable"
    assert space.tag_of("workspaces/demo/README.md") == "user"


def test_items_validation() -> None:
    assert space.normalize_items({"tmp_other": {}}) == {"tmp_other": {"days": 3}}
    assert space.normalize_items({"cache_pip": {"days": 9}}) == {"cache_pip": {}}
    for bad in ({}, {"nope": {}}, {"tmp_other": {"days": 0}}, {"tmp_other": {"days": "3"}}):
        with pytest.raises(space.SpaceError):
            space.normalize_items(bad)


# ---------------------------------------------------------------------------
# 清理项目判定
# ---------------------------------------------------------------------------


def test_scan_tmp_by_age(env) -> None:
    _write(env.root, "home/tmp/old.txt", "old", age_days=5)
    _write(env.root, "home/tmp/new.txt", "new")
    old_dir = env.root / "home/tmp/build"
    _write(env.root, "home/tmp/build/a", "aaaa")
    _age_dir(old_dir, 5)
    mixed = env.root / "home/tmp/mixed"
    _write(env.root, "home/tmp/mixed/old", "o")
    _age_dir(mixed, 5)
    _write(env.root, "home/tmp/mixed/fresh", "f")  # 目录里有新文件就整个留着
    scan = space.scan_items(env.root, {"tmp_other": {"days": 3}}, now=NOW)["tmp_other"]
    assert sorted(u.rel for u in scan.units) == ["home/tmp/build", "home/tmp/old.txt"]


def test_scan_claude_task_output_by_session(env) -> None:
    old = env.root / "home/tmp/claude-1000/-proj/sess-old"
    _write(env.root, "home/tmp/claude-1000/-proj/sess-old/tasks/t.output", "x" * 10)
    _age_dir(old, 5)
    _write(env.root, "home/tmp/claude-1000/-proj/sess-new/tasks/t.output", "y")
    scans = space.scan_items(env.root, {"claude_task_output": {"days": 3}, "tmp_other": {"days": 3}}, now=NOW)
    assert [u.rel for u in scans["claude_task_output"].units] == ["home/tmp/claude-1000/-proj/sess-old"]
    assert scans["tmp_other"].units == []  # claude-* 归上一项


def test_scan_core_dumps_need_elf_core_header(env) -> None:
    core = b"\x7fELF\x02\x01\x01" + b"\0" * 9 + (4).to_bytes(2, "little") + b"\0" * 32
    (env.root / "workspaces/demo").mkdir()
    (env.root / "workspaces/demo/core.123").write_bytes(core)
    (env.root / "workspaces/demo/core").write_text("not elf")
    exe = b"\x7fELF\x02\x01\x01" + b"\0" * 9 + (2).to_bytes(2, "little") + b"\0" * 32
    (env.root / "workspaces/demo/core.9").write_bytes(exe)
    (env.root / "home/.xdt-server").mkdir()
    (env.root / "home/.xdt-server/core.1").write_bytes(core)  # 受保护树里的不算
    units = space.scan_items(env.root, {"core_dumps": {}}, now=NOW)["core_dumps"].units
    assert [u.rel for u in units] == ["workspaces/demo/core.123"]


def test_scan_cache_roots(env) -> None:
    _write(env.root, "home/.npm/_cacache/index", "abc")
    _write(env.root, "home/.npm/other", "keep")
    _write(env.root, "home/go/pkg/mod/cache/download/x", "go")
    scans = space.scan_items(env.root, {"cache_npm": {}, "cache_go": {}, "cache_pip": {}}, now=NOW)
    assert [u.rel for u in scans["cache_npm"].units] == ["home/.npm/_cacache"]
    assert [u.rel for u in scans["cache_go"].units] == ["home/go/pkg/mod/cache/download"]
    assert scans["cache_pip"].units == []


def test_scan_workspace_regenerable_only_when_workspace_idle(env) -> None:
    _write(env.root, "workspaces/idle/src/main.py", "print()")
    _write(env.root, "workspaces/idle/web/node_modules/pkg/index.js", "x" * 50)
    _age_dir(env.root / "workspaces/idle", 40)
    _write(env.root, "workspaces/idle/web/node_modules/pkg/fresh.js", "y")  # node_modules 自己新不算工作区在改
    _write(env.root, "workspaces/busy/src/main.py", "print()")
    _write(env.root, "workspaces/busy/.venv/lib/x", "z")
    units = space.scan_items(env.root, {"workspace_regenerable": {"days": 30}}, now=NOW)["workspace_regenerable"].units
    assert [u.rel for u in units] == ["workspaces/idle/web/node_modules"]


# ---------------------------------------------------------------------------
# 执行
# ---------------------------------------------------------------------------


def test_clean_deletes_directly(env) -> None:
    _write(env.root, "home/tmp/old.txt", "payload", age_days=5)
    _write(env.root, "home/tmp/new.txt", "new")
    result = env.ops.clean({"user_id": "u1", "order_id": "ord1", "items": {"tmp_other": {}}})
    assert result["cleaned"] == ["home/tmp/old.txt"] and result["freed_bytes"] == len("payload")
    assert not (env.root / "home/tmp/old.txt").exists() and (env.root / "home/tmp/new.txt").exists()
    assert sorted(p.name for p in (env.root / "home").iterdir()) == ["tmp"]  # 没有回收站目录


def test_purge_mode_deletes_readonly_trees(env) -> None:
    _write(env.root, "home/go/pkg/mod/cache/download/m/v1.zip", "zip")
    target = env.root / "home/go/pkg/mod/cache/download/m"
    target.chmod(0o555)
    out = env.ops.clean({"user_id": "u1", "order_id": "ord3", "items": {"cache_go": {}}})
    assert out["cleaned"] == ["home/go/pkg/mod/cache/download"]
    assert not (env.root / "home/go/pkg/mod/cache/download").exists()


def test_paths_mode_refuses_protected_symlink_and_missing(env) -> None:
    _write(env.root, "home/.xdt-server/v1/claude-home/projects/p/s.jsonl", "session")
    _write(env.root, "home/plugins/p/.claude/settings.json", "{}")
    os.symlink(env.root / "home/.xdt-server", env.root / "home/link")
    paths = [
        "home/.xdt-server/v1/claude-home/projects/p/s.jsonl", "home", "workspaces", "home/plugins",
        "home/link/v1/claude-home/projects", "home/nothing",
    ]
    out = env.ops.clean({"user_id": "u1", "order_id": "ord4", "paths": paths})
    assert out["cleaned"] == []
    assert {s["path"]: s["reason"] for s in out["skipped"]} == {
        "home/.xdt-server/v1/claude-home/projects/p/s.jsonl": "space_path_protected",
        "home": "space_path_protected",
        "workspaces": "space_path_protected",
        "home/plugins": "space_path_protected",  # home 下的目录里有 .claude
        "home/link/v1/claude-home/projects": "space_path_invalid",  # 中间是软链
        "home/nothing": "space_path_missing",
    }
    assert (env.root / "home/.xdt-server/v1/claude-home/projects/p/s.jsonl").exists()
    with pytest.raises(NodeOpsError) as exc:
        env.ops.clean({"user_id": "u1", "order_id": "ord5", "paths": ["../x"]})
    assert exc.value.code == "space_path_invalid"


def test_workspace_root_is_emptied(env) -> None:
    _write(env.root, "workspaces/demo/repo/.claude/settings.json", "{}")
    _write(env.root, "workspaces/demo/repo/code.py", "x" * 10)
    _write(env.root, "workspaces/demo/notes.md", "n")
    out = env.ops.clean({"user_id": "u1", "order_id": "ord9", "paths": ["workspaces/demo"]})
    assert sorted(out["cleaned"]) == ["workspaces/demo/notes.md", "workspaces/demo/repo"]
    assert out["freed_bytes"] == 13
    assert (env.root / "workspaces/demo").is_dir() and not any((env.root / "workspaces/demo").iterdir())


def test_symlink_target_itself_is_removed_not_followed(env) -> None:
    _write(env.root, "workspaces/demo/keep.txt", "keep")
    os.symlink(env.root / "workspaces/demo", env.root / "home/tmp-link")
    out = env.ops.clean({"user_id": "u1", "order_id": "ord6", "paths": ["home/tmp-link"]})
    assert out["cleaned"] == ["home/tmp-link"]
    assert (env.root / "workspaces/demo/keep.txt").exists()


def test_open_files_are_skipped(env) -> None:
    held = _write(env.root, "home/tmp/held.log", "busy", age_days=5)
    _write(env.root, "home/tmp/free.log", "free", age_days=5)
    fd_dir = env.proc / "4242" / "fd"
    fd_dir.mkdir(parents=True)
    os.symlink(str(held), fd_dir / "3")
    out = env.ops.clean({"user_id": "u1", "order_id": "ord7", "items": {"tmp_other": {}}})
    assert out["cleaned"] == ["home/tmp/free.log"]
    assert out["skipped"] == [{"path": "home/tmp/held.log", "reason": "space_in_use"}]
    assert held.exists()


def test_clean_rejudges_instead_of_trusting_preview(env) -> None:
    _write(env.root, "home/tmp/old.txt", "old", age_days=5)
    preview = space.scan_items(env.root, {"tmp_other": {"days": 3}}, now=NOW)["tmp_other"].view()
    assert preview["paths"] == ["home/tmp/old.txt"]
    _write(env.root, "home/tmp/old.txt", "touched since preview")
    out = env.ops.clean({"user_id": "u1", "order_id": "ord8", "items": {"tmp_other": {}}})
    assert out["cleaned"] == [] and (env.root / "home/tmp/old.txt").exists()


def test_quota_usage_counts_everything(env) -> None:
    _write(env.root, "home/tmp/a", "x" * 100)
    _write(env.root, "home/.kwork-trash/1/items/1", "y" * 1000)
    assert quota.usage_bytes(env.root) == 1100


def test_list_dir_sorted_and_tagged(env) -> None:
    _write(env.root, "home/tmp/big", "x" * 500)
    _write(env.root, "home/.xdt-server/v1/a", "x" * 100)
    _write(env.root, "home/notes.txt", "x" * 10)
    listing = env.ops.list({"user_id": "u1", "path": "home"})
    names = [e["name"] for e in listing["entries"]]
    assert names == ["tmp", ".xdt-server", "notes.txt"]
    tags = {e["name"]: (e["tag"], e["protected"], e["reason"]) for e in listing["entries"]}
    assert tags == {
        "tmp": ("tmp", False, None), ".xdt-server": ("protected", True, "session"), "notes.txt": ("user", False, None),
    }
    _write(env.root, "home/plugins/p/.claude/x", "x")
    _write(env.root, "workspaces/demo/.claude/x", "x")
    assert {e["name"]: e["reason"] for e in env.ops.list({"user_id": "u1", "path": "home"})["entries"]}["plugins"] == "contains"
    ws = env.ops.list({"user_id": "u1", "path": "workspaces"})["entries"]
    assert [(e["name"], e["tag"], e["protected"]) for e in ws] == [("demo", "workspace", False)]
    assert env.ops.list({"user_id": "u1", "path": ""})["entries"][0]["reason"] == "root"


# ---------------------------------------------------------------------------
# 节点数据目录
# ---------------------------------------------------------------------------


def _node_files(env) -> None:
    data = env.tmp
    for version in ("1.0", "2.0", "3.0"):
        _write(data, f"engine-runtimes/claude/versions/{version}/bin/claude", "b" * 10)
    os.symlink(data / "engine-runtimes/claude/versions/3.0", data / "engine-runtimes/claude/current")
    os.symlink(data / "engine-runtimes/claude/versions/2.0", data / "engine-runtimes/claude/previous")
    _write(data, "engine-runtimes/state.json", "{}")
    _write(data, "logs/node-2026-10-01.log", "l" * 20)
    _write(data, "codex-auth/auth.json", "secret")
    _write(data, "operators/gone-user/home/x", "z" * 30)
    _write(data, "operators/.usage-meter/m", "m")
    _write(env.root, "home/tmp/t.txt", "t", age_days=5)


def test_node_list_rules(env) -> None:
    _node_files(env)
    top = {e["name"]: (e["tag"], e["reason"]) for e in env.ops.list({"scope": "node", "path": ""})["entries"]}
    assert top["operators"] == ("protected", "root") and top["logs"] == ("protected", "root")
    assert top["codex-auth"] == ("protected", "node") and top["proc"] == ("protected", "node")
    ops = {e["name"]: e for e in env.ops.list({"scope": "node", "path": "operators"})["entries"]}
    assert (ops["alice"]["reason"], ops["alice"]["account"]) == ("account", "alice")
    assert (ops["gone-user"]["tag"], ops["gone-user"]["protected"]) == ("orphan", False)
    assert ops[".usage-meter"]["reason"] == "node"
    versions = {e["name"]: (e["tag"], e["reason"]) for e in env.ops.list({"scope": "node", "path": "engine-runtimes/claude/versions"})["entries"]}
    assert versions == {"1.0": ("engine_old", None), "2.0": ("protected", "engine_active"), "3.0": ("protected", "engine_active")}
    engines = {e["name"]: e["reason"] for e in env.ops.list({"scope": "node", "path": "engine-runtimes"})["entries"]}
    assert engines == {"claude": "root", "state.json": "node"}
    # 账号目录里按账号的规则列，路径是节点数据目录下的写法
    inside = {e["path"]: e for e in env.ops.list({"scope": "node", "path": "operators/alice/home"})["entries"]}
    assert inside["operators/alice/home/tmp"]["tag"] == "tmp"


def test_node_clean_routes_and_refuses(env) -> None:
    _node_files(env)
    data = env.tmp
    paths = [
        "engine-runtimes/claude/versions/1.0", "engine-runtimes/claude/versions/3.0", "engine-runtimes/claude/current",
        "logs/node-2026-10-01.log", "codex-auth", "operators/gone-user", "operators/alice", "operators/alice/home/tmp/t.txt",
        "operators/alice/state", "logs/nothing",
    ]
    out = env.ops.clean({"scope": "node", "order_id": "ordn", "paths": paths})
    assert sorted(out["cleaned"]) == [
        "engine-runtimes/claude/versions/1.0", "logs/node-2026-10-01.log", "operators/alice/home/tmp/t.txt", "operators/gone-user",
    ]
    assert out["freed_bytes"] == 10 + 20 + 30 + 1
    assert {x["path"]: x["reason"] for x in out["skipped"]} == {
        "engine-runtimes/claude/versions/3.0": "space_path_protected",
        "engine-runtimes/claude/current": "space_path_protected",
        "codex-auth": "space_path_protected",
        "operators/alice": "space_path_protected",
        "operators/alice/state": "space_path_protected",
        "logs/nothing": "space_path_missing",
    }
    assert (data / "engine-runtimes/claude/versions/3.0/bin/claude").exists() and (data / "codex-auth/auth.json").exists()
    assert not (data / "operators/gone-user").exists() and not (env.root / "home/tmp/t.txt").exists()


def test_node_clean_skips_running_engine(env) -> None:
    _node_files(env)
    exe_dir = env.proc / "77"
    exe_dir.mkdir()
    (exe_dir / "fd").mkdir()
    os.symlink(str(env.tmp / "engine-runtimes/claude/versions/1.0/bin/claude"), exe_dir / "exe")
    out = env.ops.clean({"scope": "node", "order_id": "ordr", "paths": ["engine-runtimes/claude/versions/1.0"]})
    assert out["skipped"] == [{"path": "engine-runtimes/claude/versions/1.0", "reason": "space_in_use"}]
    assert (env.tmp / "engine-runtimes/claude/versions/1.0").exists()


def test_stats_levels_match_tree_stats_and_cache_children(env) -> None:
    _write(env.root, "workspaces/a/b/c/d/e.txt", "x" * 7)
    _write(env.root, "workspaces/a/b/f.txt", "y" * 3)
    _write(env.root, "workspaces/a/.claude/s", "z")
    levels = space.tree_stats_levels(env.root / "workspaces", 3)
    for rel in ("workspaces", "workspaces/a", "workspaces/a/b", "workspaces/a/b/c"):
        want = space.tree_stats(env.root / rel)
        got = levels[str(env.root / rel)]
        assert (got.bytes, got.newest, got.has_protected) == (want.bytes, want.newest, want.has_protected), rel
    assert str(env.root / "workspaces/a/b/c/d") not in levels  # 只记三层

    cache = space._StatsCache()
    assert cache.get(env.root / "workspaces").bytes == 11
    _write(env.root, "workspaces/a/b/g.txt", "q" * 100)
    assert cache.get(env.root / "workspaces/a/b").bytes == 10  # 展开下一层用的是同一次统计
    cache.drop(env.root / "workspaces/a")
    assert cache.get(env.root / "workspaces/a/b").bytes == 110
