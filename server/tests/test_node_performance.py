"""Startup repair, heartbeat batching and loop isolation regression contracts."""
from __future__ import annotations

import asyncio
import json
import threading
import os
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pytest

from awb_common.admin.admin_service import AdminService
from awb_common.config import Settings
from awb_common.node_ops import NodeOperations, UserProjectionStore
from awb_common.store.types import Operator, Workspace
from awb_node.agent import NodeAgent


class LocalStore:
    def __init__(self, root: Path):
        self.operators_root = root
        self.operators = {}
        self.workspaces = {}

    def get_operator_by_name(self, name):
        return self.operators.get(name)

    def get_operator(self, identifier):
        return next((op for op in self.operators.values() if op.id == identifier), None)

    def list_operators(self):
        return list(self.operators.values())

    def create_operator(self, name, display_name=None, **options):
        root = Path(options.get("personal_root", self.operators_root / name))
        for directory in (root, root / "home", root / "state", root / "workspaces"):
            directory.mkdir(parents=True, exist_ok=True)
        op = Operator(f"op_{name}", name, display_name or name, str(root), "now",
                      unix_user=options.get("unix_user"), unix_uid=options.get("unix_uid"),
                      unix_gid=options.get("unix_gid"), home_dir=str(root / "home"))
        self.operators[name] = op
        return op

    def used_unix_uids(self, *, exclude_operator_id=None):
        return {op.unix_uid for op in self.operators.values()
                if op.unix_uid is not None and op.id != exclude_operator_id}

    def set_operator_os_binding(self, identifier, **fields):
        return self.update_operator(identifier, **fields)

    def get_workspace(self, op, name):
        return self.workspaces.get((op.id, name))

    def list_workspaces(self, op):
        return [ws for (identifier, _), ws in self.workspaces.items() if identifier == op.id]

    def create_workspace(self, op, name):
        path = Path(op.personal_root) / "workspaces" / name
        path.mkdir(parents=True, exist_ok=True)
        ws = Workspace(f"ws_{op.id}_{name}", op.id, name, str(path), "now")
        self.workspaces[(op.id, name)] = ws
        return ws

    def set_operator_active(self, identifier, active):
        op = self.get_operator(identifier)
        op.active = active
        return op

    def set_operator_lifecycle(self, identifier, lifecycle):
        op = self.get_operator(identifier)
        op.lifecycle = lifecycle
        op.active = lifecycle == "active"
        return op

    def set_operator_model_group(self, identifier, group):
        op = self.get_operator(identifier)
        op.model_group_id = group
        return op

    def update_operator(self, identifier, **fields):
        op = self.get_operator(identifier)
        for name, value in fields.items():
            setattr(op, name, value)
        return op


def payload(name="alice", **options):
    return {"user_id": name, "username": name, "kind": "human", "assignment_revision": 1,
            "session_epoch": 1, **options}


def services(tmp_path):
    store = LocalStore(tmp_path / "operators")
    settings = Settings(data_dir=tmp_path)
    admin = AdminService(store, settings=settings)
    projections = UserProjectionStore(store, tmp_path / "projections.json")
    ops = NodeOperations(store, projections=projections, resources=None,
                         ccmgr=None, codex=None, settings=settings, admin=admin)
    return store, admin, projections, ops


def test_default_ensure_does_not_walk_existing_workspace(tmp_path):
    store, admin, _, _ = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    ws = store.create_workspace(op, "default")
    with mock.patch("awb_common.ownership.os.walk") as walk:
        admin.ensure_default_workspace(op)
    walk.assert_not_called()
    assert store.get_workspace(op, "default") == ws


@pytest.fixture
def workspace_repair_host(monkeypatch):
    """Keep real registered-root checks and recursive repair, fake host identity."""
    def ensure(op, _settings):
        root = Path(op.personal_root)
        for relative in ("home/tmp", "home/.claude", "home/.codex", "home/.agents",
                         "home/.xdt-server", "home/.ssh/keys", "state"):
            (root / relative).mkdir(parents=True, exist_ok=True)
        return SimpleNamespace(unix_uid=op.unix_uid, unix_gid=op.unix_gid)

    monkeypatch.setattr("awb_common.admin.admin_service.is_posix", lambda: True)
    monkeypatch.setattr("awb_common.admin.admin_service.ensure_unix_user", lambda *_a, **_k: ("awb_alice", 30001, 30001))
    monkeypatch.setattr("awb_common.admin.admin_service.ensure_os_tree", ensure)
    monkeypatch.setattr("awb_common.isolation.ensure_os_tree", ensure)
    monkeypatch.setattr("awb_common.admin.admin_service.doctor_operator", lambda *_a, **_k: {"ok": True})
    monkeypatch.setattr("awb_common.ownership.os.chown", lambda *_a, **_k: None, raising=False)
    # Keep marker checks and modes, while emulating the production root account.
    import os
    if os.name == "posix":
        monkeypatch.setattr(os, "fchown", lambda *_a, **_k: None)
        monkeypatch.setattr("awb_common.admin.admin_service.REPAIR_MARKER_OWNER", (os.getuid(), os.getgid()))
    # Windows cannot chmod with follow_symlinks=False. Linux keeps real modes.
    if os.name == "nt":
        original_chmod = Path.chmod
        monkeypatch.setattr(Path, "chmod", lambda path, mode, **_k: original_chmod(path, mode))


@pytest.mark.parametrize("name", ["default", "acc-history", "ssh-scratch"])
@pytest.mark.parametrize("completed", [False, True])
def test_missing_registered_workspace_keeps_record_without_recreation(tmp_path, workspace_repair_host, caplog, name, completed):
    from awb_node.session.term import TermError, resolve_workspace_root
    from awb_node.workspace.workspace_exec import run_workspace_command

    store, admin, _, ops = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    store.create_workspace(op, "default")
    ws = store.get_workspace(op, name) or store.create_workspace(op, name)
    if completed:
        assert admin.reconcile_operator_unix_users()["ok"]
    Path(ws.path).rmdir()
    for _ in range(2):
        assert admin.reconcile_operator_unix_users()["ok"]
        assert store.get_workspace(op, name) == ws
        assert not Path(ws.path).exists()
        with pytest.raises(TermError) as error:
            resolve_workspace_root(store, op, name)
        assert error.value.code == "workspace_missing"
        result = run_workspace_command(admin.settings, op, Path(ws.path), "pwd")
        assert result["exitCode"] == -1
        assert result["spawnError"] == "workspace path missing"
    warnings = [record.getMessage() for record in caplog.records if record.name == "awb.isolation"]
    assert len(warnings) == (0 if completed else 1)
    assert all(str(tmp_path) not in message for message in warnings)
    # Explicit provision/Doctor and a repeated projection must also preserve loss.
    assert admin.provision_operator(op.id)["ok"]
    assert admin.ensure_default_workspace(op)["name"] == "default"
    ops.user_projection_upsert(payload())
    ops.user_projection_upsert(payload())
    assert store.get_workspace(op, name) == ws
    assert not Path(ws.path).exists()


@pytest.mark.parametrize("name", ["default", "acc-history"])
@pytest.mark.parametrize("failure", ["permission", "file", "escape", "symlink", "broken_symlink"])
def test_registered_workspace_unsafe_root_still_blocks_repair(tmp_path, workspace_repair_host, monkeypatch, name, failure):
    store, admin, _, _ = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    store.create_workspace(op, "default")
    ws = store.get_workspace(op, name) or store.create_workspace(op, name)
    path = Path(ws.path)
    if failure == "permission":
        original_lstat = Path.lstat
        def denied(candidate, *args, **kwargs):
            if candidate == path:
                raise PermissionError("registered root denied")
            return original_lstat(candidate, *args, **kwargs)
        monkeypatch.setattr(Path, "lstat", denied)
    else:
        path.rmdir()
        if failure == "file":
            path.write_text("keep", encoding="utf-8")
        elif failure == "escape":
            ws.path = str(tmp_path / "outside-missing")
        else:
            target = path.parent / "link-target"
            if failure == "symlink":
                target.mkdir()
            try:
                path.symlink_to(target, target_is_directory=True)
            except OSError as error:
                pytest.skip(f"host cannot create symlink: {error}")
    result = admin.provision_operator(op.id)
    assert not result["ok"]
    marker, _ = admin._repair_marker(op, admin.settings)
    assert not marker.exists()
    if failure == "escape":
        assert result["code"] == "isolation_workspace_escape"
        assert not Path(ws.path).exists()
    elif failure in ("symlink", "broken_symlink"):
        assert result["code"] == "isolation_path_symlink"
        assert path.is_symlink()
    elif failure == "permission":
        assert "registered root denied" in result["error"]
    else:
        assert path.read_text(encoding="utf-8") == "keep"


@pytest.mark.parametrize("error_type", [PermissionError, FileNotFoundError])
def test_registered_workspace_child_failure_is_not_missing_root(tmp_path, workspace_repair_host, monkeypatch, error_type):
    store, admin, _, _ = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    ws = store.create_workspace(op, "default")
    child = Path(ws.path) / "root-written.txt"
    child.write_text("keep", encoding="utf-8")
    def chown(name, *_args, dir_fd=None, **_kwargs):
        path = Path(os.readlink(f"/proc/self/fd/{dir_fd}")) / name if dir_fd is not None else Path(name)
        if path == child:
            raise error_type("recursive child failed")
    monkeypatch.setattr("awb_common.ownership.os.chown", chown, raising=False)
    result = admin.provision_operator(op.id)
    assert not result["ok"]
    assert "recursive child failed" in result["error"]
    assert child.read_text(encoding="utf-8") == "keep"
    marker, _ = admin._repair_marker(op, admin.settings)
    assert not marker.exists()


def _workspace_rpc_operator(store):
    # These tests exercise workspace handling after dispatch admits an operator.
    # Use this process's identity so the fixture works in the root test container.
    return store.create_operator(
        "alice",
        unix_uid=os.getuid() if hasattr(os, "getuid") else None,
        unix_gid=os.getgid() if hasattr(os, "getgid") else None,
    )


@pytest.mark.parametrize("name", ["default", "acc-history", "ssh-scratch"])
@pytest.mark.parametrize("method,params", [
    ("fs_write", {"path": "acc-new/file.txt", "content": "keep"}),
    ("fs_write_bytes", {"path": "acc-new/file.bin", "content_base64": "a2VlcA=="}),
    ("fs_mkdir", {"path": "acc-new/sub"}),
    ("fs_list", {"path": ""}),
    ("fs_read", {"path": "acc-new/file.txt"}),
    ("workspace_exec", {"cmd": "pwd"}),
])
def test_missing_workspace_rpc_rejects_access_without_creating_root(tmp_path, name, method, params):
    from awb_common.auth import AuthContext
    from awb_node.rpc import RpcError, RpcRouter

    store, admin, _, _ = services(tmp_path)
    op = _workspace_rpc_operator(store)
    ws = store.create_workspace(op, name)
    Path(ws.path).rmdir()
    router = RpcRouter(store, settings=admin.settings)
    with pytest.raises(RpcError) as error:
        router.dispatch(AuthContext(kind="operator", operator=op), method, {"workspace": name, **params})
    assert error.value.code == "workspace_missing"
    assert "unavailable" in error.value.message
    assert store.get_workspace(op, name) == ws
    assert not Path(ws.path).exists()


@pytest.mark.parametrize("name", ["default", "acc-history"])
def test_existing_workspace_rpc_writes_and_reads_still_work(tmp_path, name):
    from awb_common.auth import AuthContext
    from awb_node.rpc import RpcRouter

    store, admin, _, _ = services(tmp_path)
    op = _workspace_rpc_operator(store)
    ws = store.create_workspace(op, name)
    router = RpcRouter(store, settings=admin.settings)
    ctx = AuthContext(kind="operator", operator=op)
    router.dispatch(ctx, "fs_mkdir", {"workspace": name, "path": "acc-dir"})
    router.dispatch(ctx, "fs_write", {"workspace": name, "path": "acc-dir/text.txt", "content": "keep"})
    router.dispatch(ctx, "fs_write_bytes", {"workspace": name, "path": "acc-dir/bytes.bin", "content_base64": "a2VlcA=="})
    assert router.dispatch(ctx, "fs_read", {"workspace": name, "path": "acc-dir/text.txt"})["content"] == "keep"
    assert (Path(ws.path) / "acc-dir/bytes.bin").read_bytes() == b"keep"


@pytest.mark.parametrize("failure,code", [
    ("escape", "fs_path_escape"), ("state", "fs_path_forbidden"),
    ("file", "workspace_missing"), ("permission", "workspace_unavailable"),
])
def test_workspace_rpc_root_guard_keeps_boundary_errors(tmp_path, monkeypatch, failure, code):
    from awb_common.auth import AuthContext
    from awb_node.rpc import RpcError, RpcRouter

    store, admin, _, _ = services(tmp_path)
    op = _workspace_rpc_operator(store)
    ws = store.create_workspace(op, "acc-history")
    root = Path(ws.path)
    root.rmdir()
    if failure == "escape":
        ws.path = str(tmp_path / "outside-missing")
    elif failure == "state":
        ws.path = str(Path(op.personal_root) / "state/missing")
    elif failure == "file":
        root.write_text("keep", encoding="utf-8")
    else:
        root.mkdir()
        original_stat = Path.stat
        def denied(path, *args, **kwargs):
            if path == root:
                raise PermissionError("denied")
            return original_stat(path, *args, **kwargs)
        monkeypatch.setattr(Path, "stat", denied)
    router = RpcRouter(store, settings=admin.settings)
    with pytest.raises(RpcError) as error:
        router.dispatch(AuthContext(kind="operator", operator=op), "fs_write",
                        {"workspace": ws.name, "path": "acc-new.txt", "content": "keep"})
    assert error.value.code == code
    if failure != "file":
        assert not (Path(ws.path) / "acc-new.txt").exists()
    else:
        assert root.read_text(encoding="utf-8") == "keep"


def test_workspace_rpc_internal_symlink_still_writes_but_escape_is_rejected(tmp_path):
    from awb_common.auth import AuthContext
    from awb_node.rpc import RpcError, RpcRouter

    store, admin, _, _ = services(tmp_path)
    op = _workspace_rpc_operator(store)
    ws = store.create_workspace(op, "acc-history")
    root = Path(ws.path)
    root.rmdir()
    target = root.parent / "acc-real"
    target.mkdir()
    try:
        root.symlink_to(target, target_is_directory=True)
    except OSError as error:
        pytest.skip(f"host cannot create symlink: {error}")
    router = RpcRouter(store, settings=admin.settings)
    ctx = AuthContext(kind="operator", operator=op)
    router.dispatch(ctx, "fs_write", {"workspace": ws.name, "path": "acc-new.txt", "content": "keep"})
    assert (target / "acc-new.txt").read_text(encoding="utf-8") == "keep"
    root.unlink()
    outside = tmp_path / "outside"
    outside.mkdir()
    root.symlink_to(outside, target_is_directory=True)
    with pytest.raises(RpcError) as error:
        router.dispatch(ctx, "fs_write", {"workspace": ws.name, "path": "acc-new.txt", "content": "keep"})
    assert error.value.code == "fs_path_escape"
    assert not (outside / "acc-new.txt").exists()


def test_startup_repairs_once_and_identity_or_version_change_repairs_again(tmp_path):
    import awb_common.isolation as isolation
    store, admin, _, _ = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    with (mock.patch("awb_common.admin.admin_service.is_posix", return_value=True),
          mock.patch("awb_common.admin.admin_service.repair_os_tree") as repair,
          mock.patch("awb_common.admin.admin_service.ensure_os_tree", create=True) as ensure,
          mock.patch("awb_common.admin.admin_service.doctor_operator", return_value={"ok": True})):
        assert admin.reconcile_operator_unix_users()["ok"]
        assert admin.reconcile_operator_unix_users()["ok"]
        assert repair.call_count == 1
        assert ensure.call_count == 1
        op.unix_gid = 30002
        assert admin.reconcile_operator_unix_users()["ok"]
        assert repair.call_count == 2
        with mock.patch.object(isolation, "OS_TREE_REPAIR_VERSION", 999, create=True):
            assert admin.reconcile_operator_unix_users()["ok"]
        assert repair.call_count == 3
        assert admin.provision_operator(op.id)["ok"]
        assert repair.call_count == 4


def test_failed_doctor_or_repair_does_not_leave_marker(tmp_path):
    store, admin, _, _ = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    with (mock.patch("awb_common.admin.admin_service.is_posix", return_value=True),
          mock.patch("awb_common.admin.admin_service.repair_os_tree") as repair,
          mock.patch("awb_common.admin.admin_service.doctor_operator", side_effect=[{"ok": False}, {"ok": True}, {"ok": True}])):
        assert not admin.reconcile_operator_unix_users()["ok"]
        assert admin.reconcile_operator_unix_users()["ok"]
        repair.side_effect = OSError("repair denied")
        assert not admin.provision_operator(op.id)["ok"]
        repair.side_effect = None
        assert admin.reconcile_operator_unix_users()["ok"]
        assert repair.call_count == 4


def test_projection_batch_flushes_once_and_identical_batch_writes_nothing(tmp_path):
    store, admin, projections, ops = services(tmp_path)
    # Windows has no provisioning; pre-provision identities keep the test portable.
    for name in ("alice", "bob"):
        op = store.create_operator(name, unix_user=f"awb_{name}", unix_uid=30001, unix_gid=30001)
        store.create_workspace(op, "default")
    with (mock.patch.object(admin, "provision_operator", return_value={"ok": True}),
          mock.patch.object(projections, "_flush_locked", wraps=projections._flush_locked) as flush):
        ops.user_projection_batch([payload(), payload("bob")])
        assert flush.call_count == 1
        ops.user_projection_batch([payload(), payload("bob")])
        assert flush.call_count == 1
        ops.user_projection_batch([payload(session_epoch=2)])
        assert flush.call_count == 2
    assert projections.epoch("alice") == 2
    assert projections.revision("bob") is None
    assert not store.get_operator_by_name("bob").active
    assert json.loads(projections.path.read_text()) == {"alice": {"revision": 1, "epoch": 2}}


def test_failed_batch_flush_retries_same_batch_and_single_remove_retries(tmp_path):
    _, _, projections, ops = services(tmp_path)
    with mock.patch("os.fsync", side_effect=OSError("disk busy")):
        with pytest.raises(OSError, match="disk busy"):
            ops.user_projection_batch([payload()])
    assert not projections.path.exists()
    ops.user_projection_batch([payload()])
    assert json.loads(projections.path.read_text())["alice"]["epoch"] == 1
    with mock.patch("os.fsync", side_effect=OSError("disk busy")):
        with pytest.raises(OSError):
            projections.remove("alice")
    assert projections.revision("alice") is None
    projections.remove("alice")
    assert json.loads(projections.path.read_text()) == {}


def test_same_revision_still_repairs_upgrade_and_retries_failed_provision(tmp_path):
    store, admin, _, ops = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    store.create_workspace(op, "default")
    with (mock.patch("awb_common.node_ops.os") as posix,
          mock.patch.object(admin, "provision_operator", side_effect=[{"ok": False, "error": "denied"}, {"ok": True}]) as provision):
        posix.name = "posix"
        with pytest.raises(Exception, match="denied"):
            ops.user_projection_upsert(payload())
        ops.user_projection_upsert(payload())
    assert provision.call_count == 2


def test_real_recursive_child_failure_never_records_completion_and_retries(tmp_path, monkeypatch):
    import awb_common.isolation as isolation
    store, admin, _, _ = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    ws = store.create_workspace(op, "default")
    child = Path(ws.path) / "root-written.txt"
    child.write_text("operator data", encoding="utf-8")
    touched = []
    denied = True

    def chown(path, uid, gid, **options):
        assert not options.get("follow_symlinks", True)
        if options.get("dir_fd") is not None:
            path = Path(os.readlink(f"/proc/self/fd/{options['dir_fd']}")) / path
        touched.append((Path(path), uid, gid))
        if Path(path) == child and denied:
            raise PermissionError("child ownership denied")

    monkeypatch.setattr(isolation, "is_posix", lambda: True)
    monkeypatch.setattr(isolation, "pwd", SimpleNamespace(getpwnam=lambda _: SimpleNamespace(pw_uid=30001, pw_gid=30001)), raising=False)
    monkeypatch.setattr(isolation.os, "chown", chown, raising=False)
    monkeypatch.setattr(isolation.os, "fchown", lambda *_a: None, raising=False)
    if os.name == "posix":
        monkeypatch.setattr("awb_common.admin.admin_service.REPAIR_MARKER_OWNER", (os.getuid(), os.getgid()))

    # Keep real mkdir/walk/repair, patch only POSIX-only link creation and chmod.
    monkeypatch.setattr(Path, "chmod", lambda *_a, **_k: None)
    monkeypatch.setattr(isolation, "_link_claude_home_customizations", lambda *_: None)
    monkeypatch.setattr(isolation, "_link_codex_home_customizations", lambda *_: None)
    monkeypatch.setattr(isolation, "harden_data_dir", lambda _: None)
    with mock.patch("awb_common.admin.admin_service.doctor_operator", return_value={"ok": True}):
        first = admin.provision_operator(op.id)
        assert not first["ok"]
        assert "child ownership denied" in first["error"]
        marker, _ = admin._repair_marker(op, admin.settings)
        assert not marker.exists()
        denied = False
        assert admin.provision_operator(op.id)["ok"]
    assert marker.exists()
    assert (child, 30001, 30001) in touched
    assert [item[0] for item in touched].count(child) == 2
    assert admin.operator_tree_repair_current(op)


def test_restored_fixed_directory_invalidates_marker_and_marker_removal_failure_blocks_repair(tmp_path):
    store, admin, _, _ = services(tmp_path)
    op = store.create_operator("alice", unix_user="awb_alice", unix_uid=30001, unix_gid=30001)
    with (mock.patch("awb_common.admin.admin_service.repair_os_tree") as repair,
          mock.patch("awb_common.admin.admin_service.doctor_operator", return_value={"ok": True})):
        assert admin.provision_operator(op.id)["ok"]
        assert admin.operator_tree_repair_current(op)
        state = Path(op.personal_root) / "state"
        state.rename(state.with_name("old-state"))
        state.mkdir()
        assert not admin.operator_tree_repair_current(op)
        assert admin.provision_operator(op.id)["ok"]
        marker, _ = admin._repair_marker(op, admin.settings)
        original_unlink = Path.unlink
        def deny_marker(path, **options):
            if path == marker:
                raise PermissionError("cannot invalidate")
            return original_unlink(path, **options)
        with mock.patch.object(Path, "unlink", deny_marker):
            result = admin.provision_operator(op.id)
        assert not result["ok"]
        assert "cannot invalidate" in result["error"]
        assert repair.call_count == 2


def test_same_revision_updates_lifecycle_epoch_and_single_calls_are_durable(tmp_path, workspace_repair_host):
    store, _, projections, ops = services(tmp_path)
    ops.user_projection_batch([payload()])
    ops.user_projection_batch([payload(active=False, lifecycle="suspended", session_epoch=4, model_group_id="g")])
    op = store.get_operator_by_name("alice")
    assert not op.active and op.lifecycle == "suspended" and op.model_group_id == "g"
    assert projections.epoch("alice") == 4
    assert json.loads(projections.path.read_text())["alice"]["epoch"] == 4
    ops.user_projection_upsert(payload(session_epoch=5))
    assert op.active and op.lifecycle == "active" and op.model_group_id is None
    assert json.loads(projections.path.read_text())["alice"]["epoch"] == 5


def test_cancellation_waits_for_worker_and_serializes_next_response():
    async def run():
        entered, release = threading.Event(), threading.Event()
        seen = []
        def batch(projections):
            seen.append(projections[0]["user_id"])
            if len(seen) == 1:
                entered.set()
                assert release.wait(3)
        settings = SimpleNamespace()
        agent = NodeAgent(settings, snapshot=lambda: {}, projection_batch=batch)
        first = asyncio.create_task(agent._apply_response({"user_projections": [payload()]}))
        assert await asyncio.to_thread(entered.wait, 3)
        first.cancel()
        second = asyncio.create_task(agent._apply_response({"user_projections": [payload("bob")]}))
        await asyncio.sleep(0.05)
        try:
            assert not first.done()
            assert seen == ["alice"]
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await first
        await second
        assert seen == ["alice", "bob"]
    asyncio.run(run())


@pytest.mark.parametrize("method", ["get_operator_by_name", "set_operator_active"])
def test_database_failure_during_revoke_still_durably_removes_all_projections(tmp_path, method):
    store, _, projections, ops = services(tmp_path)
    ops.user_projection_batch([payload(), payload("bob")])
    with mock.patch.object(store, method, side_effect=RuntimeError("database unavailable")):
        with pytest.raises(RuntimeError, match="database unavailable"):
            ops.user_projection_batch([])
    assert projections.user_ids() == set()
    assert json.loads(projections.path.read_text()) == {}
    reloaded = UserProjectionStore(store, projections.path)
    assert reloaded.revision("alice") is None and reloaded.epoch("bob") is None


def test_failed_revoke_database_and_flush_is_retried_by_same_empty_batch(tmp_path):
    store, _, projections, ops = services(tmp_path)
    ops.user_projection_batch([payload()])
    with (mock.patch.object(store, "set_operator_active", side_effect=RuntimeError("DB failed")),
          mock.patch("os.fsync", side_effect=OSError("disk failed"))):
        with pytest.raises(OSError, match="disk failed"):
            ops.user_projection_batch([])
    assert projections.revision("alice") is None
    ops.user_projection_batch([])
    assert json.loads(projections.path.read_text()) == {}


def test_inflight_old_projection_cannot_overwrite_management_revocation(tmp_path, workspace_repair_host):
    store, _, projections, ops = services(tmp_path)
    ops.user_projection_upsert(payload())
    old_entered, release_old = threading.Event(), threading.Event()
    original_get = store.get_operator_by_name
    def paused_get(name):
        op = original_get(name)
        if threading.current_thread().name == "old-heartbeat":
            old_entered.set()
            assert release_old.wait(3)
        return op
    errors = []
    def apply_old():
        try:
            ops.user_projection_upsert(payload())
        except Exception as error:
            errors.append(error)
    with mock.patch.object(store, "get_operator_by_name", paused_get):
        old = threading.Thread(target=apply_old, name="old-heartbeat")
        old.start()
        assert old_entered.wait(3)
        def apply_management():
            try:
                ops.user_projection_upsert(payload(session_epoch=2, active=False, lifecycle="suspended"))
            except Exception as error:
                errors.append(error)
        management = threading.Thread(target=apply_management)
        management.start()
        try:
            management.join(0.05)
        finally:
            release_old.set()
        old.join(3)
        management.join(3)
        assert not old.is_alive() and not management.is_alive()
    assert not errors
    assert projections.epoch("alice") == 2
    assert not store.get_operator_by_name("alice").active
    assert json.loads(projections.path.read_text())["alice"]["epoch"] == 2
    with pytest.raises(Exception, match="stale"):
        ops.user_projection_upsert(payload())
    assert not store.get_operator_by_name("alice").active
    assert projections.epoch("alice") == 2


def test_response_io_runs_offloop_serially_and_is_awaited():
    async def run():
        loop_thread = threading.get_ident()
        calls = []
        def record(name):
            def callback(value):
                assert threading.get_ident() != loop_thread, name
                calls.append(name)
                return {}
            return callback
        settings = SimpleNamespace(node_id="n", node_credential="credential", control_plane_url="http://cp")
        response = {"user_projections": [payload(), payload("bob")],
                    "runtime_config": {"revision": 1, "settings": {}},
                    "engine_update": {"generation": 1, "targets": {"claude": "1", "codex": "2"}}}
        agent = NodeAgent(settings, snapshot=lambda: {}, transport=lambda *_: response,
                          projection_upsert=record("upsert"), projection_reconcile=record("reconcile"),
                          apply_runtime_config=record("config"), apply_engine_update=record("engine"))
        await agent.heartbeat_once()
        assert calls[:4] == ["upsert", "upsert", "reconcile", "config"]
        assert agent.config_revision == 1
        for _ in range(20):
            if calls.count("engine") == 2:
                break
            await asyncio.sleep(0.01)
        assert calls.count("engine") == 2
    asyncio.run(run())
