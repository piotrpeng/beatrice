#!/usr/bin/env python3
"""One-shot operator path migration from user IDs to usernames; dry-run by default."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Iterable, Protocol
from urllib.parse import unquote, urlparse

import pymysql
from pymysql.constants import CLIENT
from pymysql.cursors import DictCursor


class MigrationError(RuntimeError):
    pass


USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


@dataclass(frozen=True)
class MysqlDsn:
    host: str
    port: int
    user: str
    password: str
    database: str

    @classmethod
    def parse(cls, value: str) -> "MysqlDsn":
        parsed = urlparse(value)
        database = unquote(parsed.path.lstrip("/"))
        if parsed.scheme not in {"mysql", "mysql+pymysql"} or not parsed.hostname:
            raise MigrationError("MySQL DSN must use mysql://")
        if not parsed.username or parsed.password is None or not database:
            raise MigrationError("MySQL DSN requires user, password, and database")
        return cls(parsed.hostname, parsed.port or 3306, unquote(parsed.username), unquote(parsed.password), database)

    def connect(self):
        return pymysql.connect(
            host=self.host, port=self.port, user=self.user, password=self.password,
            database=self.database, charset="utf8mb4", cursorclass=DictCursor,
            autocommit=False, client_flag=CLIENT.FOUND_ROWS,
            connect_timeout=10, read_timeout=60, write_timeout=60,
        )

    def public(self) -> dict[str, Any]:
        return {"host": self.host, "port": self.port, "database": self.database, "user": self.user}


@dataclass(frozen=True)
class UserAssignment:
    user_id: str
    username: str
    node_id: str | None


@dataclass(frozen=True)
class OperatorRecord:
    id: str
    name: str
    personal_root: str
    home_dir: str | None


@dataclass(frozen=True)
class WorkspaceRecord:
    id: str
    operator_id: str
    path: str


@dataclass(frozen=True)
class Manifest:
    files: int
    bytes: int
    sha256: str
    symlinks: int = 0


@dataclass
class OperatorPlan:
    node_id: str
    user_id: str
    operator_id: str
    username: str
    operator_name: str
    old_runtime_root: str
    new_runtime_root: str
    old_host_root: Path
    new_host_root: Path
    old_home_dir: str | None
    new_home_dir: str | None
    workspaces: list[dict[str, str]]
    manifest_before: Manifest
    same_directory: bool = False
    manifest_after: Manifest | None = None


@dataclass
class MigrationPlan:
    operators: list[OperatorPlan]
    blockers: list[dict[str, Any]] = field(default_factory=list)

    @property
    def ready(self) -> bool:
        return not self.blockers


class NodeStore(Protocol):
    node_id: str

    def begin(self) -> None: ...
    def commit(self) -> None: ...
    def rollback(self) -> None: ...
    def close(self) -> None: ...
    def load(self, *, for_update: bool = False) -> tuple[list[OperatorRecord], list[WorkspaceRecord]]: ...
    def update_paths(self, plan: OperatorPlan, *, reverse: bool = False) -> None: ...


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def parse_pairs(values: Iterable[str], option: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for value in values:
        key, sep, item = value.partition("=")
        key, item = key.strip(), item.strip()
        if not sep or not key or not item:
            raise MigrationError(f"{option} requires NODE=VALUE: {value!r}")
        if key in result:
            raise MigrationError(f"duplicate {option} key: {key}")
        result[key] = item
    return result


def validate_username(username: str) -> str | None:
    if not USERNAME_RE.fullmatch(username) or username in {".", ".."}:
        return "username must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}"
    return None


def posix_path(value: str, label: str) -> PurePosixPath:
    path = PurePosixPath(value)
    if not path.is_absolute() or ".." in path.parts:
        raise MigrationError(f"{label} must be an absolute normalized POSIX path: {value!r}")
    return path


def is_within(path: PurePosixPath, root: PurePosixPath) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def rewrite_path(value: str, old_root: PurePosixPath, new_root: PurePosixPath, label: str) -> str:
    path = posix_path(value, label)
    if not is_within(path, old_root):
        raise MigrationError(f"{label} is outside old root: {value!r} not under {str(old_root)!r}")
    return str(new_root / path.relative_to(old_root))


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def file_manifest(root: Path) -> Manifest:
    if not root.is_dir():
        raise MigrationError(f"source directory missing: {root}")
    entries: list[tuple[str, int, str]] = []
    symlinks: list[tuple[str, str]] = []
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root).as_posix()
        if path.is_symlink():
            symlinks.append((relative, os.readlink(path)))
        elif path.is_file():
            entries.append((relative, path.stat().st_size, sha256_file(path)))
        elif not path.is_dir():
            raise MigrationError(f"special filesystem entry is not supported: {path}")
    digest = hashlib.sha256()
    for name, size, file_hash in entries:
        digest.update(f"file\0{name}\0{size}\0{file_hash}\n".encode())
    for name, target in symlinks:
        digest.update(f"symlink\0{name}\0{target}\n".encode())
    return Manifest(
        len(entries),
        sum(item[1] for item in entries),
        digest.hexdigest(),
        len(symlinks),
    )


def _block(code: str, **details: Any) -> dict[str, Any]:
    return {"code": code, **details}


def build_plan(
    assignments: list[UserAssignment],
    node_rows: dict[str, tuple[list[OperatorRecord], list[WorkspaceRecord]]],
    node_data_dirs: dict[str, Path],
    runtime_data_dirs: dict[str, PurePosixPath],
) -> MigrationPlan:
    blockers: list[dict[str, Any]] = []
    plans: list[OperatorPlan] = []
    assignment_ids: set[str] = set()
    targets: dict[tuple[str, str], str] = {}

    for assignment in assignments:
        if assignment.user_id in assignment_ids:
            blockers.append(_block("duplicate_assignment", user_id=assignment.user_id))
        assignment_ids.add(assignment.user_id)
        error = validate_username(assignment.username)
        if error:
            blockers.append(_block("unsafe_username", user_id=assignment.user_id, username=assignment.username, error=error))
        if not assignment.node_id:
            blockers.append(_block("missing_assignment", user_id=assignment.user_id, username=assignment.username))
            continue
        key = (assignment.node_id, assignment.username)
        if key in targets and targets[key] != assignment.user_id:
            blockers.append(_block("target_conflict", node_id=assignment.node_id, username=assignment.username, user_ids=[targets[key], assignment.user_id]))
        targets[key] = assignment.user_id
        if assignment.node_id not in node_rows:
            blockers.append(_block("missing_node_dsn", node_id=assignment.node_id, user_id=assignment.user_id))
        if assignment.node_id not in node_data_dirs:
            blockers.append(_block("missing_node_data_dir", node_id=assignment.node_id, user_id=assignment.user_id))
        if assignment.node_id not in runtime_data_dirs:
            blockers.append(_block("missing_node_runtime_data_dir", node_id=assignment.node_id, user_id=assignment.user_id))

    assignments_by_node: dict[str, dict[str, UserAssignment]] = {}
    for item in assignments:
        if item.node_id:
            assignments_by_node.setdefault(item.node_id, {})[item.user_id] = item

    for node_id, node_content in node_rows.items():
        assigned = assignments_by_node.get(node_id, {})
        if node_id not in node_data_dirs or node_id not in runtime_data_dirs:
            continue
        operators, workspaces = node_content
        operators_by_user_id: dict[str, list[OperatorRecord]] = {}
        for operator in operators:
            operators_by_user_id.setdefault(operator.name, []).append(operator)
        workspaces_by_operator: dict[str, list[WorkspaceRecord]] = {}
        operator_ids = {operator.id for operator in operators}
        for workspace in workspaces:
            workspaces_by_operator.setdefault(workspace.operator_id, []).append(workspace)
            if workspace.operator_id not in operator_ids:
                blockers.append(_block("orphan_workspace", node_id=node_id, workspace_id=workspace.id, operator_id=workspace.operator_id))
        for operator in operators:
            if operator.name not in assigned:
                blockers.append(_block("unassigned_operator", node_id=node_id, operator_id=operator.id, operator_name=operator.name))

        runtime_root = runtime_data_dirs[node_id]
        if not runtime_root.is_absolute() or ".." in runtime_root.parts:
            blockers.append(_block("invalid_runtime_data_dir", node_id=node_id, path=str(runtime_root)))
            continue
        host_data = node_data_dirs[node_id].resolve()
        for user_id, assignment in assigned.items():
            matches = operators_by_user_id.get(user_id, [])
            if len(matches) != 1:
                blockers.append(_block("operator_record_mismatch", node_id=node_id, user_id=user_id, count=len(matches)))
                continue
            operator = matches[0]
            old_runtime = runtime_root / "operators" / user_id
            new_runtime = runtime_root / "operators" / assignment.username
            old_host = host_data / "operators" / user_id
            new_host = host_data / "operators" / assignment.username
            same_directory = os.path.normcase(str(old_host.resolve(strict=False))) == os.path.normcase(str(new_host.resolve(strict=False)))
            try:
                actual_root = posix_path(operator.personal_root, f"operator {user_id} personal_root")
                if actual_root != old_runtime:
                    raise MigrationError(f"personal_root is {actual_root}, expected {old_runtime}")
                if operator.home_dir is not None:
                    actual_home = posix_path(operator.home_dir, f"operator {user_id} home_dir")
                    if actual_home != old_runtime / "home":
                        raise MigrationError(f"operator {user_id} home_dir is {actual_home}, expected {old_runtime / 'home'}")
                new_home = str(new_runtime / "home")
                workspace_changes = [
                    {
                        "id": workspace.id,
                        "old_path": workspace.path,
                        "new_path": rewrite_path(workspace.path, old_runtime, new_runtime, f"workspace {workspace.id} path"),
                    }
                    for workspace in workspaces_by_operator.get(operator.id, [])
                ]
                if not old_host.is_dir():
                    raise MigrationError(f"source directory missing: {old_host}")
                if new_host.exists() and not same_directory:
                    raise MigrationError(f"target directory already exists: {new_host}")
                if old_host.parent.stat().st_dev != new_host.parent.stat().st_dev:
                    raise MigrationError(f"source and target are not on the same filesystem: {old_host} -> {new_host}")
                before = file_manifest(old_host)
            except (MigrationError, OSError) as exc:
                blockers.append(_block("operator_validation_failed", node_id=node_id, user_id=user_id, error=str(exc)))
                continue
            plans.append(
                OperatorPlan(
                    node_id=node_id, user_id=user_id, operator_id=operator.id,
                    username=assignment.username,
                    operator_name=operator.name, old_runtime_root=str(old_runtime),
                    new_runtime_root=str(new_runtime), old_host_root=old_host,
                    new_host_root=new_host, old_home_dir=operator.home_dir,
                    new_home_dir=new_home,
                    workspaces=workspace_changes,
                    manifest_before=before,
                    same_directory=same_directory,
                )
            )
    return MigrationPlan(plans, blockers)


class MysqlNodeStore:
    def __init__(self, node_id: str, dsn: MysqlDsn) -> None:
        self.node_id = node_id
        self.dsn = dsn
        self.conn = dsn.connect()

    def begin(self) -> None:
        self.conn.begin()

    def commit(self) -> None:
        self.conn.commit()

    def rollback(self) -> None:
        self.conn.rollback()

    def close(self) -> None:
        self.conn.close()

    def load(self, *, for_update: bool = False) -> tuple[list[OperatorRecord], list[WorkspaceRecord]]:
        suffix = " FOR UPDATE" if for_update else ""
        with self.conn.cursor() as cur:
            cur.execute("SELECT id,name,personal_root,home_dir FROM operators" + suffix)
            operators = [OperatorRecord(**row) for row in cur.fetchall()]
            cur.execute("SELECT id,operator_id,path FROM workspaces" + suffix)
            workspaces = [WorkspaceRecord(**row) for row in cur.fetchall()]
        return operators, workspaces

    def update_paths(self, plan: OperatorPlan, *, reverse: bool = False) -> None:
        personal_root = plan.old_runtime_root if reverse else plan.new_runtime_root
        home_dir = plan.old_home_dir if reverse else plan.new_home_dir
        expected_root = plan.new_runtime_root if reverse else plan.old_runtime_root
        expected_home = plan.new_home_dir if reverse else plan.old_home_dir
        with self.conn.cursor() as cur:
            cur.execute(
                "UPDATE operators SET personal_root=%s,home_dir=%s WHERE id=%s AND name=%s "
                "AND personal_root=%s AND (home_dir=%s OR (home_dir IS NULL AND %s IS NULL))",
                (personal_root, home_dir, plan.operator_id, plan.operator_name, expected_root, expected_home, expected_home),
            )
            if cur.rowcount != 1:
                raise MigrationError(f"operator changed during migration: {plan.node_id}/{plan.user_id}")
            for workspace in plan.workspaces:
                old_path, new_path = workspace["old_path"], workspace["new_path"]
                cur.execute(
                    "UPDATE workspaces SET path=%s WHERE id=%s AND operator_id=%s AND path=%s",
                    (old_path if reverse else new_path, workspace["id"], plan.operator_id, new_path if reverse else old_path),
                )
                if cur.rowcount != 1:
                    raise MigrationError(f"workspace changed during migration: {plan.node_id}/{workspace['id']}")


def load_assignments(cp_dsn: MysqlDsn) -> list[UserAssignment]:
    conn = cp_dsn.connect()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT u.id AS user_id,u.username,a.node_id FROM users u "
                "LEFT JOIN user_node_assignments a ON a.user_id=u.id"
            )
            return [UserAssignment(**row) for row in cur.fetchall()]
    finally:
        conn.close()


def validate_locked_rows(
    node_id: str,
    plans: list[OperatorPlan],
    locked: tuple[list[OperatorRecord], list[WorkspaceRecord]],
) -> None:
    operators, workspaces = locked
    expected_operators = {
        (item.operator_id, item.operator_name, item.old_runtime_root, item.old_home_dir)
        for item in plans
    }
    actual_operators = {(item.id, item.name, item.personal_root, item.home_dir) for item in operators}
    expected_workspaces = {
        (workspace["id"], item.operator_id, workspace["old_path"])
        for item in plans
        for workspace in item.workspaces
    }
    actual_workspaces = {(item.id, item.operator_id, item.path) for item in workspaces}
    if actual_operators != expected_operators:
        raise MigrationError(f"operator records changed after planning: {node_id}")
    if actual_workspaces != expected_workspaces:
        raise MigrationError(f"workspace records changed after planning: {node_id}")


def validate_post_update(store: NodeStore, plans: list[OperatorPlan]) -> None:
    operators, workspaces = store.load(for_update=False)
    by_id = {row.id: row for row in operators}
    workspace_by_id = {row.id: row for row in workspaces}
    for plan in plans:
        operator = by_id.get(plan.operator_id)
        if not operator or operator.name != plan.operator_name:
            raise MigrationError(f"operator identity changed: {plan.node_id}/{plan.user_id}")
        if operator.personal_root != plan.new_runtime_root or operator.home_dir != plan.new_home_dir:
            raise MigrationError(f"operator path verification failed: {plan.node_id}/{plan.user_id}")
        for expected in plan.workspaces:
            actual = workspace_by_id.get(expected["id"])
            if not actual or actual.operator_id != plan.operator_id or actual.path != expected["new_path"]:
                raise MigrationError(f"workspace path verification failed: {plan.node_id}/{expected['id']}")


def execute_plan(plan: MigrationPlan, stores: dict[str, NodeStore]) -> None:
    if not plan.ready:
        raise MigrationError("apply blocked by validation errors")
    by_node: dict[str, list[OperatorPlan]] = {}
    for item in plan.operators:
        by_node.setdefault(item.node_id, []).append(item)
    begun: list[str] = []
    moved: list[OperatorPlan] = []
    committed: list[str] = []
    try:
        for node_id in sorted(by_node):
            stores[node_id].begin()
            begun.append(node_id)
            locked = stores[node_id].load(for_update=True)
            validate_locked_rows(node_id, by_node[node_id], locked)
            for item in by_node[node_id]:
                stores[node_id].update_paths(item)
        for item in plan.operators:
            if not item.same_directory:
                os.replace(item.old_host_root, item.new_host_root)
                moved.append(item)
            item.manifest_after = file_manifest(item.new_host_root)
            if item.manifest_after != item.manifest_before:
                raise MigrationError(f"file manifest changed: {item.node_id}/{item.user_id}")
        for node_id in sorted(by_node):
            validate_post_update(stores[node_id], by_node[node_id])
        for node_id in sorted(by_node):
            stores[node_id].commit()
            committed.append(node_id)
    except Exception as exc:
        rollback_errors: list[str] = []
        for node_id in reversed(begun):
            if node_id not in committed:
                try:
                    stores[node_id].rollback()
                except Exception as rollback_exc:
                    rollback_errors.append(f"rollback {node_id}: {rollback_exc}")
        for node_id in reversed(committed):
            try:
                stores[node_id].begin()
                for item in reversed(by_node[node_id]):
                    stores[node_id].update_paths(item, reverse=True)
                stores[node_id].commit()
            except Exception as rollback_exc:
                rollback_errors.append(f"compensate {node_id}: {rollback_exc}")
                try:
                    stores[node_id].rollback()
                except Exception:
                    pass
        for item in reversed(moved):
            try:
                if item.old_host_root.exists():
                    raise MigrationError(f"rollback target already exists: {item.old_host_root}")
                os.replace(item.new_host_root, item.old_host_root)
                if file_manifest(item.old_host_root) != item.manifest_before:
                    raise MigrationError(f"rollback manifest mismatch: {item.node_id}/{item.user_id}")
            except Exception as rollback_exc:
                rollback_errors.append(f"directory rollback {item.node_id}/{item.user_id}: {rollback_exc}")
        if rollback_errors:
            raise MigrationError(f"migration failed: {exc}; rollback errors: {'; '.join(rollback_errors)}") from exc
        raise


def plan_report(plan: MigrationPlan, mode: str, connections: dict[str, Any]) -> dict[str, Any]:
    operators = []
    for item in plan.operators:
        row = asdict(item)
        row["old_host_root"] = str(item.old_host_root)
        row["new_host_root"] = str(item.new_host_root)
        operators.append(row)
    return {
        "tool": "migrate_operator_username_paths", "generated_at": utc_now(), "mode": mode,
        "ok": plan.ready, "ready_to_apply": plan.ready, "blockers": plan.blockers,
        "connections": connections,
        "summary": {"operators": len(plan.operators), "nodes": len({item.node_id for item in plan.operators})},
        "operators": operators,
        "preserves": ["operator.id", "operator.name", "source volume and backups"],
    }


def collect_plan(args) -> tuple[MigrationPlan, dict[str, MysqlNodeStore], dict[str, Any]]:
    node_dsn_values = parse_pairs(args.node_dsn, "--node-dsn")
    node_data_values = parse_pairs(args.node_data_dir, "--node-data-dir")
    runtime_values = parse_pairs(args.node_runtime_data_dir, "--node-runtime-data-dir")
    all_nodes = set(node_dsn_values) | set(node_data_values) | set(runtime_values)
    if set(node_dsn_values) != all_nodes or set(node_data_values) != all_nodes or set(runtime_values) != all_nodes:
        raise MigrationError("--node-dsn, --node-data-dir, and --node-runtime-data-dir must name the same nodes")
    cp_dsn = MysqlDsn.parse(args.cp_dsn)
    node_dsns = {name: MysqlDsn.parse(value) for name, value in node_dsn_values.items()}
    stores = {name: MysqlNodeStore(name, dsn) for name, dsn in node_dsns.items()}
    try:
        assignments = load_assignments(cp_dsn)
        rows = {name: store.load() for name, store in stores.items()}
        plan = build_plan(
            assignments, rows,
            {name: Path(value) for name, value in node_data_values.items()},
            {name: PurePosixPath(value) for name, value in runtime_values.items()},
        )
    except Exception:
        for store in stores.values():
            store.close()
        raise
    connections = {
        "control_plane": cp_dsn.public(), "nodes": {name: dsn.public() for name, dsn in node_dsns.items()},
        "node_data_dirs": node_data_values, "node_runtime_data_dirs": runtime_values,
    }
    return plan, stores, connections


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cp-dsn", required=True)
    parser.add_argument("--node-dsn", action="append", required=True, metavar="NODE=DSN")
    parser.add_argument("--node-data-dir", action="append", required=True, metavar="NODE=HOST_DIR")
    parser.add_argument("--node-runtime-data-dir", action="append", required=True, metavar="NODE=RUNTIME_DIR")
    parser.add_argument("--report", type=Path)
    parser.add_argument("--apply", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    stores: dict[str, MysqlNodeStore] = {}
    try:
        plan, stores, connections = collect_plan(args)
        if args.apply:
            execute_plan(plan, stores)
        report = plan_report(plan, "apply" if args.apply else "dry-run", connections)
        report["applied"] = bool(args.apply and plan.ready)
        code = 0 if plan.ready else 2
    except Exception as exc:
        report = {
            "tool": "migrate_operator_username_paths", "mode": "apply" if args.apply else "dry-run",
            "ok": False, "error": str(exc), "error_type": type(exc).__name__,
        }
        code = 2
    finally:
        for store in stores.values():
            store.close()
    output = json.dumps(report, ensure_ascii=False, indent=2, default=str)
    print(output)
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(output + "\n", encoding="utf-8")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
