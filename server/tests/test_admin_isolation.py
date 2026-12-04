#!/usr/bin/env python3
"""MySQL-backed tests for fixed sandbox provisioning and lifecycle."""

from __future__ import annotations

import sys
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

from sqlalchemy import inspect, text

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.admin.admin_service import AdminService  # noqa: E402
from awb_common.config import Settings  # noqa: E402
from awb_common.node_ops import NodeOperations, UserProjectionStore  # noqa: E402
from awb_common.store.base import Store  # noqa: E402
from test_mysql_util import settings_for_test  # noqa: E402

_lock = threading.Lock()


def _service(tmp: Path) -> tuple[AdminService, Store, Settings]:
    settings = settings_for_test(tmp, admin_token="admin-test-token")
    with _lock:
        store = Store(settings.mysql_config(), tmp / "operators")
        store.wipe_all_tables()
    return AdminService(store, settings=settings), store, settings


@contextmanager
def _sandbox_provision(
    *,
    user: str = "awb_alice",
    uid: int = 30001,
    doctor_ok: bool = True,
):
    def repair_directories(op, _settings, **_options):
        root = Path(op.personal_root)
        for directory in (root, root / "home", root / "state", root / "workspaces"):
            directory.mkdir(parents=True, exist_ok=True)

    with (
        mock.patch("awb_common.admin.admin_service.is_posix", return_value=True),
        mock.patch(
            "awb_common.admin.admin_service.ensure_unix_user",
            return_value=(user, uid, uid),
        ),
        mock.patch("awb_common.admin.admin_service.repair_os_tree", side_effect=repair_directories),
        mock.patch(
            "awb_common.admin.admin_service.doctor_operator",
            return_value={"ok": doctor_ok, "checks": []},
        ),
    ):
        yield


def _create(svc: AdminService, name: str = "alice") -> dict:
    with _sandbox_provision(user=f"awb_{name}"):
        return svc.create_operator(name, name.title())


def test_create_operator_always_provisions_sandbox() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, store, _ = _service(Path(td))
        result = _create(svc)
        operator = store.get_operator_by_name("alice")
        assert result["unix_user"] == "awb_alice"
        assert result["provisioned"] is True
        assert result["default_workspace"] is not None
        assert operator is not None
        assert operator.unix_uid == 30001


def test_create_operator_fails_closed_without_posix() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, _, _ = _service(Path(td))
        with mock.patch("awb_common.admin.admin_service.is_posix", return_value=False):
            try:
                svc.create_operator("alice", "Alice")
            except ValueError as error:
                assert "isolation_not_posix" in str(error)
            else:
                raise AssertionError("expected fixed sandbox to reject non-POSIX host")


def test_create_operator_cannot_disable_unix_user() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, _, _ = _service(Path(td))
        with mock.patch("os.name", "posix"):
            try:
                svc.create_operator("alice", "Alice", create_unix_user=False)
            except ValueError as error:
                assert "isolation_user_required" in str(error)
            else:
                raise AssertionError("expected Unix identity provisioning to be mandatory")


def test_lifecycle_updates_operator_without_legacy_tokens() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, store, _ = _service(Path(td))
        _create(svc)
        suspended = svc.suspend_operator("alice")
        assert suspended["ok"] is True
        assert store.get_operator_by_name("alice").active is False
        resumed = svc.resume_operator("alice")
        assert resumed["ok"] is True
        assert store.get_operator_by_name("alice").active is True


def test_store_startup_physically_drops_legacy_auth_tables() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        _, store, settings = _service(root)
        with store._session() as s:
            s.execute(text("CREATE TABLE tokens (secret MEDIUMTEXT NOT NULL)"))
            s.execute(text("CREATE TABLE claims (payload_json MEDIUMTEXT NOT NULL)"))
            s.execute(text("INSERT INTO tokens(secret) VALUES (:v)"), {"v": "awb_plaintext"})
            s.execute(
                text("INSERT INTO claims(payload_json) VALUES (:v)"),
                {"v": '{"access_token":"secret"}'},
            )
        Store(settings.mysql_config(), root / "operators")
        assert not {"tokens", "claims"} & set(inspect(store.engine).get_table_names())


def test_store_startup_drops_control_plane_only_operator_columns() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        _, store, settings = _service(root)
        with store._session() as s:
            s.execute(text("ALTER TABLE operators ADD COLUMN password_hash VARCHAR(256) NULL"))
            s.execute(text("ALTER TABLE operators ADD COLUMN isolation_mode VARCHAR(32) NULL"))
        Store(settings.mysql_config(), root / "operators")
        columns = {c["name"] for c in inspect(store.engine).get_columns("operators")}
        assert not {"password_hash", "isolation_mode"} & columns


def test_archive_preserves_unix_identity() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, store, _ = _service(Path(td))
        _create(svc)
        before = store.get_operator_by_name("alice")
        result = svc.archive_operator("alice")
        after = store.get_operator_by_name("alice")
        assert result["ok"] is True
        assert before is not None and after is not None
        assert after.lifecycle == "archived"
        assert after.unix_user == before.unix_user
        assert after.unix_uid == before.unix_uid
        assert after.home_dir == before.home_dir


def test_store_rejects_duplicate_uid_binding() -> None:
    with tempfile.TemporaryDirectory() as td:
        _, store, _ = _service(Path(td))
        store.create_operator(
            "marcus",
            "Marcus",
            unix_user="awb_marcus",
            unix_uid=30003,
            unix_gid=30003,
            created_unix=True,
        )
        try:
            store.create_operator(
                "smoke",
                "Smoke",
                unix_user="awb_smoke",
                unix_uid=30003,
                unix_gid=30003,
            )
        except ValueError as error:
            assert "operator already exists" in str(error)
        else:
            raise AssertionError("expected duplicate unix uid to be rejected")


def test_provision_repairs_missing_identity() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, store, _ = _service(Path(td))
        store.create_operator("alice", "Alice")
        with _sandbox_provision():
            result = svc.provision_operator("alice")
        operator = store.get_operator_by_name("alice")
        assert result["ok"] is True
        assert operator is not None
        assert operator.unix_user == "awb_alice"
        assert operator.unix_uid == 30001
        workspace = store.get_workspace(operator, "default")
        assert workspace is not None
        assert result["default_workspace"]["name"] == "default"
        assert workspace.name == "default"


def test_provision_is_idempotent_for_default_workspace() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, store, _ = _service(Path(td))
        store.create_operator("alice", "Alice")
        with _sandbox_provision():
            first = svc.provision_operator("alice")
            second = svc.provision_operator("alice")
        operator = store.get_operator_by_name("alice")
        assert operator is not None
        assert first["default_workspace"]["id"] == second["default_workspace"]["id"]
        assert len(store.list_workspaces(operator)) == 1


def test_reconcile_provisions_active_and_skips_archived() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, store, _ = _service(Path(td))
        active = store.create_operator("alice", "Alice")
        archived = store.create_operator("bob", "Bob")
        store.set_operator_lifecycle(archived.id, "archived")
        calls: list[str] = []

        def provision(identifier: str) -> dict:
            calls.append(identifier)
            return {"ok": True}

        with (
            mock.patch("awb_common.admin.admin_service.is_posix", return_value=True),
            mock.patch.object(svc, "provision_operator", side_effect=provision),
        ):
            result = svc.reconcile_operator_unix_users()
        assert result["ok"] is True
        assert calls == [active.id]
        assert result["skipped"] == [archived.name]


def test_repair_duplicate_unix_uids_keeps_oldest() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, store, _ = _service(Path(td))
        store.drop_unix_uid_unique_index()
        store.create_operator(
            "smoke",
            "Smoke",
            unix_user="awb_smoke",
            unix_uid=30003,
            unix_gid=30003,
            created_unix=True,
        )
        store.create_operator(
            "marcus",
            "Marcus",
            unix_user="awb_marcus",
            unix_uid=30003,
            unix_gid=30003,
            created_unix=True,
        )
        with store._session() as s:
            s.execute(
                text("UPDATE operators SET created_at = :at WHERE name = :name"),
                [
                    {"at": "2026-08-14T17:09:09+08:00", "name": "smoke"},
                    {"at": "2026-08-15T17:18:58+08:00", "name": "marcus"},
                ],
            )
        with (
            mock.patch("awb_common.admin.admin_service.allocate_unix_uid", return_value=30004),
            mock.patch(
                "awb_common.admin.admin_service.ensure_unix_user",
                return_value=("awb_marcus", 30004, 30004),
            ),
            mock.patch("awb_common.admin.admin_service.repair_os_tree", return_value=None),
        ):
            result = svc.repair_duplicate_unix_uids()
        assert result["ok"] is True
        assert result["repaired"][0]["name"] == "marcus"
        assert store.used_unix_uids() == {30003, 30004}


def test_projection_upsert_creates_default_workspace() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        svc, store, settings = _service(root)
        ops = NodeOperations(
            store,
            projections=UserProjectionStore(store, root / "projections.json"),
            resources=None,
            ccmgr=None,
            codex=None,
            settings=settings,
            admin=svc,
        )
        with _sandbox_provision():
            result = ops.user_projection_upsert(
                {
                    "user_id": "user_immutable_123",
                    "username": "alice",
                    "display_name": "Alice",
                    "kind": "human",
                    "assignment_revision": 1,
                    "session_epoch": 1,
                }
            )
        operator = store.get_operator_by_name("user_immutable_123")
        assert operator is not None
        workspace = store.get_workspace(operator, "default")
        assert workspace is not None
        assert result["default_workspace"]["name"] == "default"
        assert workspace.path.endswith(str(Path("alice") / "workspaces" / "default"))


def test_projection_upsert_backfills_missing_default_workspace() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        svc, store, settings = _service(root)
        store.create_operator(
            "user_immutable_123",
            "Alice",
            personal_root=root / "operators" / "alice",
            unix_user="awb_alice",
            unix_uid=30001,
            unix_gid=30001,
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        ops = NodeOperations(
            store,
            projections=UserProjectionStore(store, root / "projections.json"),
            resources=None,
            ccmgr=None,
            codex=None,
            settings=settings,
            admin=svc,
        )
        with _sandbox_provision():
            result = ops.user_projection_upsert(
                {
                    "user_id": "user_immutable_123",
                    "username": "alice",
                    "display_name": "Alice",
                    "kind": "human",
                    "assignment_revision": 2,
                    "session_epoch": 1,
                }
            )
        operator = store.get_operator_by_name("user_immutable_123")
        assert operator is not None
        assert store.get_workspace(operator, "default") is not None
        assert result["default_workspace"]["name"] == "default"


def test_projection_upsert_skips_archived_unprojected_user() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        svc, store, settings = _service(root)
        ops = NodeOperations(
            store,
            projections=UserProjectionStore(store, root / "projections.json"),
            resources=None,
            ccmgr=None,
            codex=None,
            settings=settings,
            admin=svc,
        )
        result = ops.user_projection_upsert(
            {
                "user_id": "user_archived",
                "username": "archived",
                "kind": "human",
                "assignment_revision": 1,
                "lifecycle": "archived",
            }
        )
        assert result["skipped"] == "archived_unprojected"
        assert store.get_operator_by_name("user_archived") is None


def test_projection_upsert_retries_failed_provision() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        svc, store, settings = _service(root)
        ops = NodeOperations(
            store,
            projections=UserProjectionStore(store, root / "projections.json"),
            resources=None,
            ccmgr=None,
            codex=None,
            settings=settings,
            admin=svc,
        )
        payload = {
            "user_id": "user_retry",
            "username": "retry",
            "display_name": "Retry",
            "kind": "human",
            "assignment_revision": 1,
            "session_epoch": 1,
        }
        with (
            mock.patch("awb_common.node_ops.os") as posix_os,
            mock.patch.object(
                svc,
                "provision_operator",
                side_effect=[
                    {"ok": False, "code": "isolation_error", "error": "first fail"},
                    {"ok": True, "doctor": {"ok": True}},
                ],
            ) as provision,
        ):
            posix_os.name = "posix"
            try:
                ops.user_projection_upsert(payload)
            except Exception as error:
                assert "first fail" in str(error)
            else:
                raise AssertionError("expected first provision to fail")
            operator = store.get_operator_by_name("user_retry")
            assert operator is not None
            result = ops.user_projection_upsert({**payload, "assignment_revision": 1})
        assert provision.call_count == 2
        assert result["provision"]["ok"] is True


def test_projection_reconcile_stops_removed_operator_runtime() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        svc, store, settings = _service(root)
        projections = UserProjectionStore(store, root / "projections.json")
        ops = NodeOperations(
            store,
            projections=projections,
            resources=None,
            ccmgr=None,
            codex=None,
            settings=settings,
            admin=svc,
        )
        with _sandbox_provision():
            ops.user_projection_upsert(
                {
                    "user_id": "user_gone",
                    "username": "gone",
                    "display_name": "Gone",
                    "kind": "human",
                    "assignment_revision": 1,
                    "session_epoch": 1,
                }
            )
        stopped: list[str] = []
        with mock.patch.object(
            svc,
            "_stop_operator_runtime",
            side_effect=lambda op: stopped.append(op.name),
        ):
            ops.user_projection_reconcile(set())
        assert stopped == ["user_gone"]
        operator = store.get_operator_by_name("user_gone")
        assert operator is not None
        assert operator.active is False


def test_operator_list_reports_unix_identity() -> None:
    with tempfile.TemporaryDirectory() as td:
        svc, _, _ = _service(Path(td))
        _create(svc)
        alice = next(row for row in svc.list_operators() if row["name"] == "alice")
        assert alice["unix_user"] == "awb_alice"
        assert alice["lifecycle"] == "active"
