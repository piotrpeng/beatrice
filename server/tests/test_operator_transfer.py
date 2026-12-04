"""账号跨节点迁移：按清单增量同步的正确性与安全性，以及账本行搬迁的正确性。

L1 层。行导入导出走的是真 :class:`Store` 的 mixin 代码，只把底层库换成 SQLite 内存库
（节点 ``Store._init_schema`` 全是 MySQL 专用 DDL，跑不了 SQLite；这里直接
``metadata.create_all`` 建表，等价于 ``sqlite_control_store`` 的做法）。
"""

from __future__ import annotations

import io
import json
import os
import stat
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.pool import StaticPool

from awb_common.admin.operator_transfer import OperatorTransfer, frame_header
from awb_common.node_ops import UserProjectionStore
from awb_common.store.base import Store
from awb_common.store.models import NodeBase, SessionRow, TurnRow, WorkspaceRow
from awb_common.store.transfer import TransferError
from awb_common.store.types import Operator


def sqlite_node_store(operators_root: Path) -> Store:
    """真 Store，只把库换成 SQLite 内存库（建表绕过 MySQL 专用 migration）。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _enable_foreign_keys(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    store = Store.__new__(Store)
    store.mysql = None
    store.operators_root = Path(operators_root)
    store.operators_root.mkdir(parents=True, exist_ok=True)
    store.engine = engine
    from awb_common.db import make_sessionmaker

    store._sessionmaker = make_sessionmaker(engine)
    NodeBase.metadata.create_all(engine)
    return store


def _settings(data_dir: Path) -> MagicMock:
    settings = MagicMock()
    settings.data_dir = str(data_dir)
    return settings


def _make_operator(store: Store, username: str, *, uid: int = 30003) -> Operator:
    root = store.operators_root / username
    return store.create_operator(
        username,
        f"User {username}",
        personal_root=root,
        unix_user=f"awb_{username}",
        unix_uid=uid,
        unix_gid=uid,
        home_dir=str(root / "home"),
    )


def _seed_tree(root: Path) -> None:
    """造一份富含各类成员的 operator 落盘数据。"""
    (root / "home" / "tmp").mkdir(parents=True, exist_ok=True)
    (root / "home" / "tmp" / "scratch").write_text("runtime scratch", encoding="utf-8")
    claude_projects = root / "home" / ".xdt-server" / "v1" / "claude-home" / "projects" / "-work"
    claude_projects.mkdir(parents=True, exist_ok=True)
    (claude_projects / "sess-1.jsonl").write_text('{"role":"user"}', encoding="utf-8")
    codex_sessions = root / "home" / ".xdt-server" / "v1" / "codex-home" / "sessions" / "2026" / "09" / "15"
    codex_sessions.mkdir(parents=True, exist_ok=True)
    (codex_sessions / "rollout-abc.jsonl").write_text("rollout", encoding="utf-8")
    # 派生凭据：不该进归档。config.toml 不是凭据了——它是用户自己的插件配置，
    # 要跟着人走（见 test_export_carries_codex_plugin_config_to_the_target_node）。
    codex_home = root / "home" / ".xdt-server" / "v1" / "codex-home"
    (codex_home / "auth.json").write_text("SECRET-TOKEN", encoding="utf-8")
    (codex_home / "config.toml").write_text('[plugins."p@m"]\nenabled = true\n', encoding="utf-8")
    ssh = root / "home" / ".ssh"
    (ssh / "keys").mkdir(parents=True, exist_ok=True)
    (ssh / "hosts.json").write_text('{"hosts":[]}', encoding="utf-8")
    (ssh / "keys" / "id-abc").write_text("PRIVATE KEY", encoding="utf-8")
    # workspaces + 一个 git 化工作区
    ws = root / "workspaces" / "default"
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "README.md").write_text("hello", encoding="utf-8")
    (ws / "uploads").mkdir(exist_ok=True)
    (ws / "uploads" / "attach.png").write_bytes(b"\x89PNG")
    # 运行态 state：不搬（只有 state/ssh/targets 要搬）
    (root / "state" / "ccmgr").mkdir(parents=True, exist_ok=True)
    (root / "state" / "ccmgr" / "op.sock").write_text("socket", encoding="utf-8")
    targets = root / "state" / "ssh" / "targets"
    targets.mkdir(parents=True, exist_ok=True)
    (targets / "sess-1.json").write_text('{"host":"1.2.3.4"}', encoding="utf-8")


def _pair(tmp_path: Path, username: str = "mia", seed=None):
    """源 / 目标两个节点上的同名账号，返回 (src, source, dst, target)。"""
    store_src = sqlite_node_store(tmp_path / "src" / "operators")
    source = _make_operator(store_src, username, uid=30020)
    (seed or _seed_tree)(Path(source.personal_root))
    store_dst = sqlite_node_store(tmp_path / "dst" / "operators")
    target = _make_operator(store_dst, username, uid=30021)
    src = OperatorTransfer(store_src, _settings(tmp_path / "src" / "data"), MagicMock())
    dst = OperatorTransfer(store_dst, _settings(tmp_path / "dst" / "data"), MagicMock())
    return src, source, dst, target


def _manifest(src: OperatorTransfer, source: Operator) -> bytes:
    return b"".join(src.manifest_chunks(source))


def _sync(src, source, dst, target, *, rows: bool = False, tamper=None):
    """一轮同步，与控制面转发的四步一一对应。返回 (plan, stage)。"""
    plan = dst.plan(target, io.BytesIO(_manifest(src, source)))
    need = dst.need_path(target).read_bytes().splitlines(keepends=True)
    stream = b"".join(src.export_chunks(source, need, rows=rows))
    if tamper:
        stream = tamper(stream)
    return plan, dst.stage(target, io.BytesIO(stream))


def _migrate(src, source, dst, target) -> dict:
    _sync(src, source, dst, target)
    _sync(src, source, dst, target, rows=True)
    return dst.commit(target)


def test_employee_transfer_preserves_private_runtime_in_platform_storage(tmp_path):
    from awb_common.team_runtime import employee_runtime_root

    src, source, dst, target = _pair(tmp_path)
    source.kind = target.kind = "ai"
    tree = employee_runtime_root(src.settings.data_dir, source.id)
    history = Path("a" * 64) / "home" / ".xdt-server" / "v1" / "claude-home" / "projects" / "test.jsonl"
    (tree / history).parent.mkdir(parents=True)
    (tree / history).write_text("fixture history")
    _migrate(src, source, dst, target)
    dest = employee_runtime_root(dst.settings.data_dir, target.id)
    assert (dest / history).read_text() == "fixture history"
    assert not (Path(target.personal_root) / "team-runtime").exists()


def _manifest_names(data: bytes) -> set[str]:
    names = set()
    for line in data.splitlines():
        item = json.loads(line)
        if isinstance(item, list):
            names.add(item[0])
    return names


def test_manifest_includes_data_and_excludes_runtime_and_credentials(tmp_path: Path) -> None:
    src, source, dst, target = _pair(tmp_path)

    names = _manifest_names(_manifest(src, source))
    # 必须搬：transcript / rollout / ssh 主机与密钥 / 工作区 / uploads
    assert "home/.xdt-server/v1/claude-home/projects/-work/sess-1.jsonl" in names
    assert "home/.xdt-server/v1/codex-home/sessions/2026/09/15/rollout-abc.jsonl" in names
    assert "home/.ssh/hosts.json" in names
    assert "home/.ssh/keys/id-abc" in names
    assert "workspaces/default/README.md" in names
    assert "workspaces/default/uploads/attach.png" in names
    assert "state/ssh/targets/sess-1.json" in names
    # 必须排除：运行态 tmp / cc-mgr socket / codex 派生凭据
    assert "home/tmp/scratch" not in names and "home/tmp" not in names
    assert "home/.xdt-server/v1/codex-home/auth.json" not in names
    # codex 插件配置是用户数据，必须搬。
    assert "home/.xdt-server/v1/codex-home/config.toml" in names
    assert not any(n.startswith("state/ccmgr") for n in names)

    # 凭据内容绝不能以任何形式出现在传输流里
    _sync(src, source, dst, target)
    need = dst.need_path(target).read_bytes().splitlines(keepends=True)
    assert need, "第一轮应当要全部文件"
    assert b"SECRET-TOKEN" not in b"".join(src.export_chunks(source, need, rows=True))


def test_migration_restores_files_rows_and_rewrites_paths(tmp_path: Path) -> None:
    src, source, dst, target = _pair(tmp_path, "bob")
    ws = src.store.create_workspace(source, "default")
    sess = src.store.create_session(source, ws, title="desktop-sess", engine="claude")
    src.store.update_session(str(sess["id"]), resume_id="uuid-1", status="running")
    dst.store.create_workspace(target, "default")

    result = _migrate(src, source, dst, target)

    assert result["rows"]["workspaces"] == 1
    assert result["rows"]["sessions"] == 1
    troot = Path(target.personal_root)
    assert (troot / "workspaces" / "default" / "uploads" / "attach.png").read_bytes() == b"\x89PNG"
    assert (troot / "home" / ".ssh" / "keys" / "id-abc").read_text(encoding="utf-8") == "PRIVATE KEY"
    assert (troot / "home" / ".xdt-server" / "v1" / "claude-home" / "projects" / "-work" / "sess-1.jsonl").is_file()
    assert (troot / "state" / "ssh" / "targets" / "sess-1.json").is_file()
    # Codex 插件启用条目跟着人走；派生凭据不被带过来
    codex_home = troot / "home" / ".xdt-server" / "v1" / "codex-home"
    assert '[plugins."p@m"]' in (codex_home / "config.toml").read_text(encoding="utf-8")
    assert not (codex_home / "auth.json").exists()
    assert result["files_total"] == sum(
        1 for item in map(json.loads, _manifest(src, source).splitlines()) if isinstance(item, list) and item[1] == "f"
    )

    # 行：workspace 路径重写到目标前缀、session resume 保留、running 降为 idle
    with dst.store._session() as s:
        row = s.scalars(select(WorkspaceRow).where(WorkspaceRow.operator_id == target.id)).one()
        assert row.path == str((troot / "workspaces" / "default").resolve())
        assert str(tmp_path / "src") not in row.path
    sessions = dst.store.list_sessions(target)
    assert len(sessions) == 1
    assert sessions[0]["resume_id"] == "uuid-1"
    assert sessions[0]["status"] == "idle"
    assert [w["name"] for w in dst.store.list_workspaces_all("bob")] == ["default"]
    # 归位后跑了一次隔离供给修复；暂存随落位删掉
    dst.admin._repair_operator_tree.assert_called_once_with(target)
    assert not (dst.store.operators_root / ".awb-migrate" / target.name).exists()
    # 暂存根只有 root 能进：operator 进程摸不到别人的、也摸不到自己的半成品
    assert stat.S_IMODE((dst.store.operators_root / ".awb-migrate").stat().st_mode) == 0o700


def test_second_round_only_sends_what_changed_and_drops_what_was_deleted(tmp_path: Path) -> None:
    src, source, dst, target = _pair(tmp_path)
    first, _ = _sync(src, source, dst, target)
    assert first["need_files"] == first["total_files"] > 0

    ws = Path(source.personal_root) / "workspaces" / "default"
    (ws / "README.md").write_text("hello again", encoding="utf-8")
    (ws / "new.txt").write_text("new", encoding="utf-8")
    (ws / "uploads" / "attach.png").unlink()
    (ws / "uploads").rmdir()
    (ws / "run.sh").write_text("#!/bin/sh\n", encoding="utf-8")
    os.chmod(ws / "run.sh", 0o644)
    _sync(src, source, dst, target)
    os.chmod(ws / "run.sh", 0o755)  # 只改权限：不重传，原地 chmod

    second, staged = _sync(src, source, dst, target)
    assert second["need_files"] == 0 and staged["files"] == 0
    tree = dst.store.operators_root / ".awb-migrate" / target.name / "tree"
    assert (tree / "workspaces/default/README.md").read_text(encoding="utf-8") == "hello again"
    assert (tree / "workspaces/default/new.txt").read_text(encoding="utf-8") == "new"
    assert not (tree / "workspaces/default/uploads").exists()
    assert stat.S_IMODE((tree / "workspaces/default/run.sh").stat().st_mode) == 0o755


def test_file_changed_after_manifest_is_resent_next_round(tmp_path: Path) -> None:
    """预拷贝中途被改的文件：本轮落的是新内容 + 清单里的旧时间，下一轮必然重传。"""
    src, source, dst, target = _pair(tmp_path)
    readme = Path(source.personal_root) / "workspaces" / "default" / "README.md"
    os.utime(readme, ns=(1_000_000_000, 1_000_000_000))
    dst.plan(target, io.BytesIO(_manifest(src, source)))
    readme.write_text("HELLO", encoding="utf-8")  # 同样长度，时间变了
    need = dst.need_path(target).read_bytes().splitlines(keepends=True)
    dst.stage(target, io.BytesIO(b"".join(src.export_chunks(source, need, rows=False))))

    plan, _ = _sync(src, source, dst, target)
    assert plan["need_files"] == 1
    tree = dst.store.operators_root / ".awb-migrate" / target.name / "tree"
    assert (tree / "workspaces/default/README.md").stat().st_mtime_ns == readme.stat().st_mtime_ns


def test_interrupted_round_keeps_finished_files(tmp_path: Path) -> None:
    """传到一半断掉：已写完的文件留着，重试只补剩下的；半截文件不会以正式名出现。"""
    src, source, dst, target = _pair(tmp_path)
    dst.plan(target, io.BytesIO(_manifest(src, source)))
    need = dst.need_path(target).read_bytes().splitlines(keepends=True)
    stream = b"".join(src.export_chunks(source, need, rows=False))
    cut = stream.index(b"PRIVATE KEY") + 3  # 断在某个文件中间
    with pytest.raises(TransferError) as exc:
        dst.stage(target, io.BytesIO(stream[:cut]))
    assert exc.value.code == "transfer_truncated"

    retry, staged = _sync(src, source, dst, target)
    assert 0 < retry["need_files"] < len(need)
    assert staged["files"] == retry["need_files"]
    tree = dst.store.operators_root / ".awb-migrate" / target.name / "tree"
    assert not [p for p in tree.rglob(".awb-tmp-*")]


def test_stage_rejects_corrupted_content_and_drops_staging(tmp_path: Path) -> None:
    src, source, dst, target = _pair(tmp_path)
    with pytest.raises(TransferError) as exc:
        _sync(src, source, dst, target, tamper=lambda b: b.replace(b"PRIVATE KEY", b"PRIVATE KEX"))
    assert exc.value.code == "transfer_checksum_mismatch"
    assert not (dst.store.operators_root / ".awb-migrate" / target.name).exists()


def test_plan_requires_target_unix_identity(tmp_path: Path) -> None:
    src, source, dst, _ = _pair(tmp_path, "dave")
    target = Operator(
        id="op_nouid",
        name="dave",
        display_name="Dave",
        personal_root=str(dst.store.operators_root / "dave"),
        created_at="2026-01-01T00:00:00+08:00",
        unix_user=None,
        unix_uid=None,
        unix_gid=None,
    )
    with pytest.raises(TransferError) as exc:
        dst.plan(target, io.BytesIO(_manifest(src, source)))
    assert exc.value.code == "transfer_target_unprovisioned"


def _evil_manifest(*entries: list) -> io.BytesIO:
    body = frame_header({"v": 2, "root": "/data/operators/eve"})
    for entry in entries:
        body += json.dumps(entry).encode() + b"\n"
    return io.BytesIO(body + frame_header({"end": True, "count": len(entries)}))


@pytest.mark.parametrize(
    "entries",
    [
        [["home", "d", 0, 0, 0o755, ""], ["home/../../etc/passwd", "f", 5, 0, 0o644, ""]],
        [["etc", "d", 0, 0, 0o755, ""]],
        [["/etc/passwd", "f", 5, 0, 0o644, ""]],
        # 先放一条指向系统目录的软链，再借它把条目建到暂存树外面
        [["home", "d", 0, 0, 0o755, ""], ["home/etc", "l", 0, 0, 0o777, "/etc"], ["home/etc/cron.d", "d", 0, 0, 0o755, ""]],
    ],
    ids=["dotdot", "outside-tops", "absolute", "through-symlink"],
)
def test_plan_rejects_unsafe_manifest(tmp_path: Path, entries) -> None:
    store_dst = sqlite_node_store(tmp_path / "dst" / "operators")
    target = _make_operator(store_dst, "eve")
    dst = OperatorTransfer(store_dst, _settings(tmp_path / "dst" / "data"), MagicMock())
    with pytest.raises(TransferError) as exc:
        dst.plan(target, _evil_manifest(*entries))
    assert exc.value.code == "transfer_unsafe_member"


def test_stage_rejects_files_outside_the_plan(tmp_path: Path) -> None:
    src, source, dst, target = _pair(tmp_path)
    dst.plan(target, io.BytesIO(_manifest(src, source)))
    stream = frame_header({"f": "home/.bashrc-not-planned", "n": 1}) + b"x"
    with pytest.raises(TransferError) as exc:
        dst.stage(target, io.BytesIO(stream))
    assert exc.value.code == "transfer_bad_stream"


def test_truncated_manifest_does_not_prune_staging(tmp_path: Path) -> None:
    """清单半截：没收到结尾就不能拿「没见过」当「源上已删」，否则会把暂存删光。"""
    src, source, dst, target = _pair(tmp_path)
    _sync(src, source, dst, target)
    data = _manifest(src, source)
    with pytest.raises(TransferError) as exc:
        dst.plan(target, io.BytesIO(data[: data.index(b"\n") + 1]))
    assert exc.value.code == "transfer_truncated"
    tree = dst.store.operators_root / ".awb-migrate" / target.name / "tree"
    assert (tree / "workspaces/default/README.md").is_file()


def test_source_never_reads_through_symlinks(tmp_path: Path) -> None:
    """预拷贝时用户在线：把目录换成指向系统路径的软链，源节点也不能跟进去读。"""
    secret_dir = tmp_path / "rootonly"
    secret_dir.mkdir()
    (secret_dir / "shadow").write_text("ROOT-SECRET", encoding="utf-8")
    src, source, dst, target = _pair(tmp_path)
    ws = Path(source.personal_root) / "workspaces" / "default"
    os.symlink(secret_dir, ws / "linked")

    names = _manifest_names(_manifest(src, source))
    assert "workspaces/default/linked" in names
    assert "workspaces/default/linked/shadow" not in names

    # 清单列的时候还是目录、导出时被换成了软链：逐级 O_NOFOLLOW 打不开，跳过
    need = [json.dumps(["workspaces/default/linked/shadow", 11, 0, 0o644]).encode() + b"\n"]
    stream = b"".join(src.export_chunks(source, need, rows=False))
    assert b"ROOT-SECRET" not in stream
    assert json.loads(stream.splitlines()[-1])["files"] == 0


def _round_trip(tmp_path: Path, seed) -> tuple[dict, Path]:
    src, source, dst, target = _pair(tmp_path, seed=seed)
    return _migrate(src, source, dst, target), Path(target.personal_root)


def test_migration_keeps_venv_symlinks_exec_bits_and_mtimes(tmp_path: Path) -> None:
    """venv 的绝对路径软链、可执行位、修改时间、只读目录都要原样落到目标节点。

    丢了软链整单迁移失败；丢了可执行位，脚本跑不起来、git 仓库因 filemode 整片变脏。"""

    def seed(root: Path) -> None:
        _seed_tree(root)
        ws = root / "workspaces" / "default"
        (ws / ".venv" / "bin").mkdir(parents=True)
        os.symlink("/usr/bin/python3", ws / ".venv" / "bin" / "python")
        os.symlink("../../../../../../usr/lib", ws / ".venv" / "lib-escape")
        os.symlink(str(ws / "README.md"), root / "home" / "abs-into-workspace")
        script = ws / "gradlew"
        script.write_text("#!/bin/sh\necho hi\n", encoding="utf-8")
        script.chmod(0o755)
        os.utime(script, (1_600_000_000, 1_600_000_000))
        frozen = ws / "modcache"
        frozen.mkdir()
        (frozen / "pinned.go").write_text("package x", encoding="utf-8")
        (frozen / "pinned.go").chmod(0o444)
        frozen.chmod(0o555)
        os.mkfifo(ws / "agent.fifo")
        (ws / "hard-a").write_text("same inode", encoding="utf-8")
        os.link(ws / "hard-a", ws / "hard-b")

    committed, troot = _round_trip(tmp_path, seed)
    ws = troot / "workspaces" / "default"
    try:
        assert os.readlink(ws / ".venv" / "bin" / "python") == "/usr/bin/python3"
        assert os.readlink(ws / ".venv" / "lib-escape") == "../../../../../../usr/lib"
        assert os.readlink(troot / "home" / "abs-into-workspace").endswith("workspaces/default/README.md")
        script = ws / "gradlew"
        assert stat.S_IMODE(script.stat().st_mode) == 0o755
        assert int(script.stat().st_mtime) == 1_600_000_000
        assert stat.S_IMODE((ws / "modcache").stat().st_mode) == 0o555
        assert stat.S_IMODE((ws / "modcache" / "pinned.go").stat().st_mode) == 0o444
        # 管道是运行态：清单里就跳过
        assert not (ws / "agent.fifo").exists()
        # 硬链各传一份，内容都在
        assert (ws / "hard-b").read_text(encoding="utf-8") == "same inode"
    finally:
        (ws / "modcache").chmod(0o755)


def test_migration_carries_state_user_settings_and_drops_stale_state(tmp_path: Path) -> None:
    """``state`` 里的用户数据（Codex 智能子代理开关、Kwork 记忆）跟着搬；目标节点上次留下的旧绑定被替换掉。"""

    def seed(root: Path) -> None:
        _seed_tree(root)
        (root / "state" / "codex").mkdir(parents=True, exist_ok=True)
        (root / "state" / "codex" / "smart-subagent.json").write_text('{"enabled": true}', encoding="utf-8")
        (root / "state" / "codex" / "op.sock").write_text("runtime", encoding="utf-8")
        memory = root / "state" / "maker-memory" / "ssh-awb-0123456789abcdef"
        memory.mkdir(parents=True)
        (memory / "feedback_x.md").write_text("---\ntitle: t\n---\nbody\n", encoding="utf-8")

    src, source, dst, target = _pair(tmp_path, seed=seed)
    stale = Path(target.personal_root) / "state" / "ssh" / "targets"
    stale.mkdir(parents=True)
    (stale / "old-sess.json").write_text('{"host":"stale"}', encoding="utf-8")

    _migrate(src, source, dst, target)
    troot = Path(target.personal_root)
    assert (troot / "state" / "codex" / "smart-subagent.json").read_text(encoding="utf-8") == '{"enabled": true}'
    assert not (troot / "state" / "codex" / "op.sock").exists()
    assert (troot / "state" / "ssh" / "targets" / "sess-1.json").is_file()
    assert not (troot / "state" / "ssh" / "targets" / "old-sess.json").exists()
    assert (troot / "state" / "maker-memory" / "ssh-awb-0123456789abcdef" / "feedback_x.md").read_text(
        encoding="utf-8"
    ) == "---\ntitle: t\n---\nbody\n"


def test_commit_refuses_without_a_final_round(tmp_path: Path) -> None:
    """只预拷贝过、没跑冻结后带账本行的那一轮，不许落位。"""
    src, source, dst, target = _pair(tmp_path)
    _sync(src, source, dst, target)
    with pytest.raises(TransferError) as exc:
        dst.commit(target)
    assert exc.value.code == "transfer_no_plan"

def test_replace_rows_rejects_orphan_session(tmp_path: Path) -> None:
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "frank")
    rows = {
        "operator": {"lifecycle": "active"},
        "workspaces": [],
        "sessions": [
            {
                "id": "sess_1",
                "operator_id": operator.id,
                "workspace_id": "ws_missing",
                "title": "t",
                "engine": "claude",
                "resume_id": None,
                "status": "idle",
                "created_at": "2026-01-01T00:00:00+08:00",
                "updated_at": "2026-01-01T00:00:00+08:00",
            }
        ],
        "turns": [],
        "compliance_hits": [],
    }
    with pytest.raises(TransferError) as exc:
        store.replace_operator_rows(
            operator, rows, source_root=str(tmp_path), target_root=operator.personal_root
        )
    assert exc.value.code == "transfer_orphan_session"


def test_import_failure_rolls_back_rows(tmp_path: Path) -> None:
    """行导入中途失败时整段回滚，目标节点不留下半套数据。"""
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "grace")
    ws = store.create_workspace(operator, "default")
    sess = store.create_session(operator, ws, title="keep", engine="claude")
    before = store.list_sessions(operator)
    assert len(before) == 1

    bad_rows = {
        "operator": {"lifecycle": "active"},
        "workspaces": [
            {
                "id": "ws_new",
                "operator_id": operator.id,
                "name": "default",
                "path": str(Path(operator.personal_root) / "workspaces" / "default"),
                "created_at": "2026-01-01T00:00:00+08:00",
            }
        ],
        # session 指向不存在的 workspace → 在插入阶段之前就被拦，事务未动
        "sessions": [
            {
                "id": "sess_bad",
                "operator_id": operator.id,
                "workspace_id": "ws_missing",
                "title": "t",
                "engine": "claude",
                "resume_id": None,
                "status": "idle",
                "created_at": "2026-01-01T00:00:00+08:00",
                "updated_at": "2026-01-01T00:00:00+08:00",
            }
        ],
        "turns": [],
        "compliance_hits": [],
    }
    with pytest.raises(TransferError):
        store.replace_operator_rows(
            operator, bad_rows, source_root=str(tmp_path), target_root=operator.personal_root
        )
    # 原有数据完好
    after = store.list_sessions(operator)
    assert [s["id"] for s in after] == [str(sess["id"])]


def test_replace_rows_preserves_session_ids_and_leaves_usage_detail_alone(tmp_path: Path) -> None:
    """会话 id 原样保留（引擎会话映射要认它）；本节点已有的用量明细和汇总不动。"""
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "heidi")
    _seed_history(store, operator)

    store.replace_operator_rows(
        operator, _ledger_rows(operator), source_root=str(tmp_path), target_root=operator.personal_root
    )

    with store._session() as s:
        assert s.scalars(select(SessionRow.id)).all() == ["sess_import"]
    assert _history_counts(store) == {"turns": 1, "compliance_hits": 1, "usage_daily": 1}
    refreshed = store.get_operator(operator.id)
    assert refreshed is not None and refreshed.token_quota_5h == 123456


def test_replace_rows_leaves_local_history_summaries_alone(tmp_path: Path) -> None:
    """迁回曾待过的节点：那里留着的历史明细和汇总还在，不会被导入冲掉。"""
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "judy")
    _seed_history(store, operator)
    rows = {"operator": {"lifecycle": "active"}, "workspaces": [], "sessions": []}

    store.replace_operator_rows(
        operator, rows, source_root=str(tmp_path), target_root=operator.personal_root
    )

    assert _history_counts(store) == {"turns": 1, "compliance_hits": 1, "usage_daily": 1}


def test_export_rows_carry_no_usage_history(tmp_path: Path) -> None:
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "export")
    _seed_history(store, operator)

    exported = store.export_operator_rows(operator)

    assert set(exported) == {"operator", "workspaces", "sessions"}


def _ledger_rows(operator: Operator) -> dict[str, object]:
    at = "2026-01-01T10:00:00+08:00"
    return {
        "operator": {"lifecycle": "active", "token_quota_5h": 123456},
        "workspaces": [
            {
                "id": "ws_import",
                "operator_id": operator.id,
                "name": "default",
                "path": str(Path(operator.personal_root) / "workspaces" / "default"),
                "created_at": at,
            }
        ],
        "sessions": [
            {
                "id": "sess_import",
                "operator_id": operator.id,
                "workspace_id": "ws_import",
                "title": "t",
                "engine": "claude",
                "resume_id": "r1",
                "status": "idle",
                "created_at": at,
                "updated_at": at,
            }
        ],
    }


def _seed_history(store: Store, operator: Operator) -> None:
    """本节点上已有的历史用量：一条明细、一条合规命中、一条日汇总。"""
    from awb_common.store.models import ComplianceHitRow, UsageDailyRow

    at = "2026-01-01T10:00:00+08:00"
    with store._session() as s:
        s.add(
            TurnRow(
                id="turn_hist",
                session_id="sess_gone",
                operator_id=operator.id,
                status="ok",
                created_at=at,
                input_tokens=10,
                output_tokens=5,
                cache_read_tokens=0,
                cache_creation_tokens=0,
                total_cost_usd=0.01,
                model="m",
                engine="claude",
            )
        )
        s.add(
            ComplianceHitRow(
                id="hit_hist",
                operator_id=operator.id,
                session_id="sess_gone",
                engine="claude",
                category="cyber",
                created_at=at,
            )
        )
        s.add(
            UsageDailyRow(
                id="uday_hist",
                day="2026-01-01",
                operator_id=operator.id,
                engine="claude",
                model="m",
                input_tokens=1,
                output_tokens=1,
                cache_read_tokens=0,
                cache_creation_tokens=0,
                total_cost_usd=0.1,
                turns=1,
                created_at=at,
            )
        )


def _history_owner_ids(store: Store) -> set[str]:
    from sqlalchemy import text

    with store._session() as s:
        return {
            str(row[0])
            for table in ("turns", "compliance_hits", "usage_daily")
            for row in s.execute(text(f"SELECT DISTINCT operator_id FROM {table}")).all()
        }


def _history_counts(store: Store) -> dict[str, int]:
    from sqlalchemy import text

    with store._session() as s:
        return {
            table: int(s.scalar(text(f"SELECT COUNT(*) FROM {table}")) or 0)
            for table in ("turns", "compliance_hits", "usage_daily")
        }


def test_sessions_scope_still_wipes_usage_history(tmp_path: Path) -> None:
    """管理端「清理节点数据」选会话范围，就是要把该账号的用量明细和汇总一并清掉。"""
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "wipe-sessions")
    _seed_history(store, operator)
    ops = _ops_for(store)

    result = ops.user_data_cleanup(
        {"user_id": operator.id, "scopes": ["runtime", "sessions", "workspaces"]}
    )

    assert result["deleted"] == {
        "turns": 1,
        "compliance_hits": 1,
        "sessions": 0,
        "summaries": 1,
        "workspaces": 0,
    }
    ops.admin._stop_operator_runtime.assert_called_once_with(operator)
    assert _history_counts(store) == {"turns": 0, "compliance_hits": 0, "usage_daily": 0}


def test_ledger_scope_removes_session_rows_but_keeps_usage_history(tmp_path: Path) -> None:
    """迁移失败回滚清目标节点：会话和工作区登记没了，本节点的历史用量还在。"""
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "rollback")
    store.replace_operator_rows(
        operator, _ledger_rows(operator), source_root=str(tmp_path), target_root=operator.personal_root
    )
    _seed_history(store, operator)
    ops = _ops_for(store)

    result = ops.user_data_cleanup({"user_id": operator.id, "scopes": ["runtime", "ledger"]})

    assert result["deleted"] == {"sessions": 1, "workspaces": 1}
    with store._session() as s:
        assert s.scalars(select(SessionRow.id)).all() == []
        assert s.scalars(select(WorkspaceRow.id)).all() == []
    assert _history_counts(store) == {"turns": 1, "compliance_hits": 1, "usage_daily": 1}


def test_account_scope_deletes_account_but_keeps_usage_history(tmp_path: Path) -> None:
    """账号迁走后清源节点：账号、会话、目录都没了，本节点的历史用量还在；再清一次当成功。"""
    from awb_common.admin.admin_service import AdminService

    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "leaver")
    root = Path(operator.personal_root)
    _seed_tree(root)
    store.replace_operator_rows(
        operator, _ledger_rows(operator), source_root=str(tmp_path), target_root=operator.personal_root
    )
    _seed_history(store, operator)
    ops = _ops_for(store)
    admin = AdminService.__new__(AdminService)
    admin.store = store
    admin._stop_operator_runtime = MagicMock(return_value={})
    ops.admin = admin

    result = ops.user_data_cleanup({"user_id": operator.id, "scopes": ["account"]})

    assert result["removed"] is True
    assert store.get_operator(operator.id) is None
    assert not root.exists()
    with store._session() as s:
        assert s.scalars(select(SessionRow.id)).all() == []
        assert s.scalars(select(WorkspaceRow.id)).all() == []
    assert _history_counts(store) == {"turns": 1, "compliance_hits": 1, "usage_daily": 1}
    assert _history_owner_ids(store) == {operator.name}, "历史用量改挂到账号名（控制面用户 id）下"
    again = ops.user_data_cleanup({"user_id": operator.id, "scopes": ["account"]})
    assert again == {"ok": True, "removed": False}


def test_keep_history_delete_survives_session_day_key_collision(tmp_path: Path) -> None:
    """来回迁移后，账号名下已有同一天同一会话的行：改挂时重复的旧行丢掉，不撞唯一键。"""
    from awb_common.store.models import UsageSessionDayRow

    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "boomerang")
    with store._session() as s:
        for owner in (operator.name, operator.id):
            s.add(
                UsageSessionDayRow(
                    id=f"usd_{owner}",
                    day="2026-01-01",
                    operator_id=owner,
                    session_id="sess_same",
                    created_at="2026-01-01T00:00:00+08:00",
                )
            )

    store.delete_operator(operator.id, keep_history=True)

    with store._session() as s:
        rows = s.scalars(select(UsageSessionDayRow)).all()
    assert [(r.operator_id, r.session_id) for r in rows] == [(operator.name, "sess_same")]


def test_orphan_cleanup_purges_history_only_for_accounts_the_control_plane_deleted(
    tmp_path: Path,
) -> None:
    """账号迁走后历史用量留在源节点；控制面仍有这个账号就不动，删号之后才清。"""
    store = sqlite_node_store(tmp_path / "operators")
    gone = _make_operator(store, "gone")
    _seed_history(store, gone)
    store.delete_operator(gone.id, keep_history=True)
    alive = _make_operator(store, "alive")
    ops = _ops_for(store)

    kept = ops.orphan_cleanup({"known": [gone.name, alive.id]})
    assert kept["history_rows"] == 0
    assert _history_counts(store) == {"turns": 1, "compliance_hits": 1, "usage_daily": 1}

    purged = ops.orphan_cleanup({"known": [alive.id]})
    assert purged["history_rows"] == 3
    assert _history_counts(store) == {"turns": 0, "compliance_hits": 0, "usage_daily": 0}


def _ops_for(store: Store) -> "NodeOperations":
    from awb_common.node_ops import NodeOperations

    ops = NodeOperations.__new__(NodeOperations)
    ops.store = store
    ops.admin = MagicMock()
    return ops


def test_cleanup_files_scope_wipes_user_data_but_keeps_skeleton_and_runtime_state(
    tmp_path: Path,
) -> None:
    """files 范围清掉迁移搬走的全部内容（含库里没登记的目录），顶层目录和节点运行态不动。"""
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "wipe")
    root = Path(operator.personal_root)
    _seed_tree(root)
    (root / "workspaces" / "unregistered").mkdir(parents=True)
    (root / "workspaces" / "unregistered" / "a.txt").write_text("x", encoding="utf-8")
    (root / "state" / "maker-memory").mkdir(parents=True)
    (root / "state" / "maker-memory" / "fts.db").write_text("x", encoding="utf-8")
    (root / "state" / "ccmgr").mkdir(parents=True, exist_ok=True)

    result = _ops_for(store).user_data_cleanup(
        {"user_id": operator.id, "scopes": ["runtime", "sessions", "workspaces", "files"]}
    )

    assert result["ok"] is True
    assert list((root / "home").iterdir()) == []
    assert list((root / "workspaces").iterdir()) == []
    assert not (root / "state" / "maker-memory").exists()
    assert (root / "state" / "ccmgr").is_dir()


def test_cleanup_files_scope_reports_entries_it_cannot_remove(tmp_path: Path, monkeypatch) -> None:
    """删不掉的条目要报错，不能让控制面当成已清理。"""
    import awb_common.admin.operator_transfer as transfer

    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "stuck")
    root = Path(operator.personal_root)
    (root / "home").mkdir(parents=True)
    (root / "home" / "stuck.txt").write_text("x", encoding="utf-8")
    (root / "home" / "gone.txt").write_text("x", encoding="utf-8")
    real_remove = transfer._remove

    def fake_remove(path: Path) -> None:
        if path.name == "stuck.txt":
            raise PermissionError("denied")
        real_remove(path)

    monkeypatch.setattr(transfer, "_remove", fake_remove)

    from awb_common.node_ops import NodeOpsError

    with pytest.raises(NodeOpsError) as exc:
        _ops_for(store).user_data_cleanup({"user_id": operator.id, "scopes": ["files"]})

    assert exc.value.code == "cleanup_incomplete"
    assert "home/stuck.txt" in str(exc.value)
    assert not (root / "home" / "gone.txt").exists()


def test_replace_waits_for_compaction_ledger_lock(tmp_path: Path, monkeypatch) -> None:
    """强制交错：真实 compactor 持锁时 replace 不能进入事务，释放后才能原子导入。"""
    import awb_common.store.usage_compaction as compaction

    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "locked")
    rows = _ledger_rows(operator)
    compactor_inside = threading.Event()
    release = threading.Event()
    replace_started = threading.Event()
    replace_finished = threading.Event()
    original_pending_range = compaction._pending_range

    def paused_pending_range(*args, **kwargs):
        compactor_inside.set()
        assert release.wait(timeout=5)
        return original_pending_range(*args, **kwargs)

    monkeypatch.setattr(compaction, "_pending_range", paused_pending_range)

    def compact() -> None:
        compaction.compact_usage_days(store)

    def replace() -> None:
        replace_started.set()
        store.replace_operator_rows(
            operator, rows, source_root=str(tmp_path), target_root=operator.personal_root
        )
        replace_finished.set()

    with ThreadPoolExecutor(max_workers=2) as pool:
        compactor = pool.submit(compact)
        assert compactor_inside.wait(timeout=5)
        importer = pool.submit(replace)
        assert replace_started.wait(timeout=5)
        assert not replace_finished.wait(timeout=0.2), "replace 绕过了 compaction 共用锁"
        release.set()
        compactor.result(timeout=5)
        importer.result(timeout=5)

    assert replace_finished.is_set()
    assert store.export_operator_rows(operator)["sessions"][0]["id"] == "sess_import"


def test_projection_remove_revokes_revision_and_deactivates(tmp_path: Path) -> None:
    """迁移驱逐源节点用的 remove：摘掉 revision 并把账号标记为不可用。

    没有这一步，flip 之后源节点在下一次心跳对账前仍会接受旧节点票（实测可达 ~25s），
    重连的客户端会挂在源站上。
    """
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "ivan")
    projections = UserProjectionStore(store, tmp_path / "user-projections.json")
    projections.upsert(
        {
            "user_id": operator.name,
            "username": "ivan",
            "kind": "human",
            "assignment_revision": 3,
            "session_epoch": 1,
        }
    )
    assert projections.revision(operator.name) == 3

    removed = projections.remove(operator.name)
    assert removed is True
    # revision 没了 -> 旧票的 assignment_revision 对不上，节点当场拒绝
    assert projections.revision(operator.name) is None
    assert projections.epoch(operator.name) is None
    refreshed = store.get_operator_by_name(operator.name)
    assert refreshed is not None and refreshed.active is False
    # 幂等：再摘一次返回 False，不报错
    assert projections.remove(operator.name) is False


def _ops_with_real_delete(store: Store):
    from awb_common.node_ops import NodeOperations

    ops = NodeOperations.__new__(NodeOperations)
    ops.store = store
    ops.admin = MagicMock()

    def delete(operator_id: str) -> dict:
        op = store.get_operator(operator_id)
        store.delete_operator(operator_id)
        return {"ok": True, "name": op.name}

    ops.admin.delete_operator.side_effect = delete
    return ops


def test_user_delete_removes_operator_and_tolerates_missing(tmp_path: Path) -> None:
    """控制面删号先调节点 user_delete：节点上的账号真删掉；本节点没有这个账号也算删完。"""
    store = sqlite_node_store(tmp_path / "operators")
    operator = _make_operator(store, "gone")
    ops = _ops_with_real_delete(store)

    assert ops.user_delete({"user_id": operator.id})["removed"] is True
    assert store.get_operator(operator.id) is None
    assert ops.user_delete({"user_id": operator.id}) == {"ok": True, "removed": False}


def test_orphan_cleanup_only_removes_inactive_operators_unknown_to_control_plane(tmp_path: Path) -> None:
    """只清「节点已不在册、控制面也没有」的账号；在册的、停用的、迁走但控制面仍在的都不动。"""
    store = sqlite_node_store(tmp_path / "operators")
    live = _make_operator(store, "live", uid=30010)
    orphan = _make_operator(store, "orphan", uid=30011)
    moved = _make_operator(store, "moved", uid=30012)
    suspended = _make_operator(store, "sus", uid=30013)
    for op in (orphan, moved):
        store.set_operator_active(op.id, False)
    store.set_operator_lifecycle(suspended.id, "suspended")
    ops = _ops_with_real_delete(store)

    result = ops.orphan_cleanup({"known": [live.name, moved.name, suspended.name]})

    assert result == {"ok": True, "removed": [orphan.name], "failed": [], "history_rows": 0}
    assert {op.name for op in store.list_operators()} == {live.name, moved.name, suspended.name}
    with pytest.raises(Exception):
        ops.orphan_cleanup({"known": []})



def test_every_staged_entry_is_handed_to_the_target_operator(tmp_path: Path, monkeypatch) -> None:
    """root 写进暂存树的目录、文件、软链，全部交给目标节点的 uid/gid（不是源节点的）。"""
    import awb_common.admin.operator_transfer as mod

    owned: dict[str, tuple] = {}
    monkeypatch.setattr(mod, "chown_path_to_operator", lambda path, *, uid, gid: owned.__setitem__(str(path), (uid, gid)))

    def fd_chown(fd: int, *, uid, gid) -> None:
        owned[f"inode:{os.fstat(fd).st_ino}"] = (uid, gid)  # 临时名改名后 inode 不变

    monkeypatch.setattr(mod, "chown_fd_to_operator", fd_chown)

    def seed(root: Path) -> None:
        _seed_tree(root)
        os.symlink("/usr/bin/python3", root / "workspaces" / "default" / "py")

    src, source, dst, target = _pair(tmp_path, seed=seed)
    _sync(src, source, dst, target)
    tree = dst.store.operators_root / ".awb-migrate" / target.name / "tree"
    missing = [
        p
        for p in tree.rglob("*")
        if (f"inode:{p.lstat().st_ino}" if p.is_file() and not p.is_symlink() else str(p)) not in owned
    ]
    assert not missing, missing[:5]
    assert set(owned.values()) == {(30021, 30021)}


def test_final_round_cut_before_its_end_cannot_be_committed(tmp_path: Path) -> None:
    """最后一轮账本行收到了、结尾没收到：不能拿这份不完整的暂存落位。"""
    src, source, dst, target = _pair(tmp_path)
    _sync(src, source, dst, target)
    with pytest.raises(TransferError):
        _sync(src, source, dst, target, rows=True, tamper=lambda b: b[: b.rindex(b'{"end"')])
    with pytest.raises(TransferError) as exc:
        dst.commit(target)
    assert exc.value.code == "transfer_no_plan"


@pytest.mark.parametrize("failure", [None, "repair", "doctor"])
def test_commit_records_repair_for_projection_only_after_success(tmp_path, monkeypatch, failure):
    """目录换 inode 后，成功落位不应在推投影时再遍历；失败不得留下可信标记。"""
    from awb_common.admin.admin_service import AdminService
    from awb_common.node_ops import NodeOperations

    src, source, dst, target = _pair(tmp_path)
    settings = dst.settings
    admin = AdminService(dst.store, settings=settings)
    dst.admin = admin
    src.store.create_workspace(source, "default")
    dst.store.create_workspace(target, "default")
    (Path(target.personal_root) / "home").mkdir(exist_ok=True)
    (Path(target.personal_root) / "state").mkdir(exist_ok=True)
    admin._record_repair_marker(target, settings)
    assert admin.operator_tree_repair_current(target)

    def repair(op):
        assert not admin.operator_tree_repair_current(op)
        if failure == "repair":
            raise OSError("repair failed")

    monkeypatch.setattr(admin, "_repair_operator_tree", MagicMock(side_effect=repair))
    monkeypatch.setattr(admin, "operator_doctor", lambda _id: {"ok": failure != "doctor"})
    _sync(src, source, dst, target, rows=True)
    if failure:
        with pytest.raises((OSError, TransferError)):
            dst.commit(target)
        assert not admin.operator_tree_repair_current(target)
        marker, _ = admin._repair_marker(target, settings)
        assert not marker.exists()
    else:
        dst.commit(target)
        assert admin.operator_tree_repair_current(target)
        ops = NodeOperations.__new__(NodeOperations)
        ops.admin, ops.store, ops._provision_retry = admin, dst.store, set()
        assert not ops._needs_os_provision(target)
        admin._repair_operator_tree.assert_called_once_with(target)
        marker, _ = admin._repair_marker(target, settings)
        assert stat.S_IMODE(marker.stat().st_mode) == 0o600
        assert stat.S_IMODE(marker.parent.stat().st_mode) == 0o700
