#!/usr/bin/env python3
"""One-shot legacy standalone to multi-node migration; dry-run by default."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
import urllib.error
import urllib.request
import uuid
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import unquote, urlparse

import pymysql
from pymysql.cursors import DictCursor

LEGACY_TABLES = {
    "operators": {"id", "name", "display_name", "personal_root", "created_at", "active", "password_hash"},
    "workspaces": {"id", "operator_id", "name", "path", "created_at"},
    "sessions": {"id", "operator_id", "workspace_id", "title", "engine", "resume_id", "status", "created_at", "updated_at"},
    "turns": {"id", "session_id", "operator_id", "status", "input_text", "output_text", "error", "created_at", "finished_at", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "total_cost_usd", "model"},
    "approvals": {"id", "turn_id", "session_id", "tool_name", "detail", "status", "created_at", "resolved_at"},
    "platform_settings": {"setting_key", "value_json", "updated_at", "updated_by"},
}
CP_TABLES = {
    "nodes": {"id"},
    "users": {"id", "username", "display_name", "password_hash", "active", "created_at", "updated_at"},
    "user_node_assignments": {"user_id", "node_id", "revision", "assigned_at", "updated_at"},
    "platform_settings": LEGACY_TABLES["platform_settings"],
}
NODE_TABLES = {
    name: columns
    for name, columns in LEGACY_TABLES.items()
    if name not in {"operators", "approvals"}
}
NODE_TABLES["operators"] = {
    "id", "name", "display_name", "personal_root", "created_at", "active",
    "unix_user", "unix_uid", "unix_gid", "home_dir", "credential_mode", "lifecycle",
    "created_unix", "workspace_quota_bytes", "updated_at",
}
BUSINESS_TABLES = ("operators", "workspaces", "sessions", "turns")
USAGE_COLUMNS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "total_cost_usd")
CP_COUNT_TABLES = ("schema_meta", "nodes", "node_credentials", "users", "user_node_assignments", "platform_settings")
NODE_COUNT_TABLES = ("operators", "workspaces", "sessions", "turns", "platform_settings")
CP_REPLACE_TABLES = ("user_node_assignments", "users", "platform_settings")
NODE_REPLACE_TABLES = ("turns", "sessions", "workspaces", "operators", "platform_settings")
EXPECTED_FKS = {
    "control_plane": {
        ("user_node_assignments", "user_id", "users", "id"),
        ("user_node_assignments", "node_id", "nodes", "id"),
    },
    "node": {
        ("workspaces", "operator_id", "operators", "id"),
        ("sessions", "operator_id", "operators", "id"),
        ("sessions", "workspace_id", "workspaces", "id"),
        ("turns", "operator_id", "operators", "id"),
        ("turns", "session_id", "sessions", "id"),
    },
}


class MigrationError(RuntimeError):
    pass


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
            autocommit=False, connect_timeout=10, read_timeout=60, write_timeout=60,
        )

    def public(self) -> dict[str, Any]:
        return {"host": self.host, "port": self.port, "database": self.database, "user": self.user}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def parse_pairs(values: Iterable[str], option: str) -> dict[str, str]:
    result = {}
    for value in values:
        key, sep, item = value.partition("=")
        if not sep or not key.strip() or not item.strip():
            raise MigrationError(f"{option} requires NAME=VALUE: {value!r}")
        key, item = key.strip(), item.strip()
        if key in result:
            raise MigrationError(f"duplicate {option} key: {key}")
        result[key] = item
    return result


def fetch_all(conn, table: str) -> list[dict[str, Any]]:
    with conn.cursor() as cur:
        cur.execute(f"SELECT * FROM `{table}`")
        return list(cur.fetchall())


def table_columns(conn, database: str) -> dict[str, set[str]]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA=%s ORDER BY TABLE_NAME,ORDINAL_POSITION", (database,),
        )
        result: dict[str, set[str]] = defaultdict(set)
        for row in cur.fetchall():
            result[row["TABLE_NAME"]].add(row["COLUMN_NAME"])
        return dict(result)


def validate_schema(conn, database: str, expected: dict[str, set[str]]) -> list[dict[str, Any]]:
    actual = table_columns(conn, database)
    issues = []
    for table, columns in expected.items():
        missing = sorted(columns - actual.get(table, set()))
        if table not in actual or missing:
            issues.append({"table": table, "missing_table": table not in actual, "missing_columns": missing})
    return issues


def validate_foreign_keys(conn, database: str, expected: set[tuple[str, str, str, str]]) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT TABLE_NAME,COLUMN_NAME,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME "
            "FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=%s "
            "AND REFERENCED_TABLE_NAME IS NOT NULL", (database,),
        )
        actual = {(row["TABLE_NAME"], row["COLUMN_NAME"], row["REFERENCED_TABLE_NAME"], row["REFERENCED_COLUMN_NAME"]) for row in cur.fetchall()}
    missing = sorted(expected - actual)
    return {"ok": not missing, "missing": [list(item) for item in missing], "actual_count": len(actual)}


def table_counts(conn, tables: Iterable[str], database: str | None = None) -> dict[str, int]:
    result = {}
    prefix = f"`{database}`." if database else ""
    with conn.cursor() as cur:
        for table in tables:
            cur.execute(f"SELECT COUNT(*) AS n FROM {prefix}`{table}`")
            result[table] = int(cur.fetchone()["n"])
    return result


def orphan_checks(rows: dict[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
    ids = {table: {row["id"] for row in rows[table]} for table in BUSINESS_TABLES}
    checks = (
        ("workspaces", "operator_id", "operators"), ("sessions", "operator_id", "operators"),
        ("sessions", "workspace_id", "workspaces"), ("turns", "operator_id", "operators"),
        ("turns", "session_id", "sessions"),
    )
    result = []
    for table, column, parent in checks:
        missing = sorted({row[column] for row in rows[table] if row[column] not in ids[parent]})
        if missing:
            result.append({"table": table, "column": column, "parent": parent, "count": len(missing), "sample": missing[:20]})
    return result


def password_status(operator: dict[str, Any], prefix: str) -> dict[str, Any]:
    stored = operator.get("password_hash")
    env_name = prefix + operator["name"].upper().replace("-", "_")
    valid = isinstance(stored, str) and stored.startswith("scrypt$") and len(stored.split("$")) == 6
    supplied = bool(os.environ.get(env_name))
    return {"stored_hash_valid": valid, "replacement_env": env_name, "replacement_supplied": supplied, "ready": valid or supplied}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def manifest(root: Path | None) -> dict[str, Any]:
    if root is None or not root.is_dir():
        return {"available": False, "path": str(root) if root else None, "files": 0, "symlinks": 0, "bytes": 0, "manifest_sha256": None}
    entries = []
    for path in sorted(root.rglob("*")):
        name = path.relative_to(root).as_posix()
        if path.is_symlink():
            entries.append(("link", name, os.readlink(path)))
        elif path.is_file():
            entries.append(("file", name, path.stat().st_size, sha256_file(path)))
    digest = hashlib.sha256()
    for entry in entries:
        digest.update(("\0".join(str(value) for value in entry) + "\n").encode())
    files = [entry for entry in entries if entry[0] == "file"]
    return {
        "available": True, "path": str(root), "files": len(files),
        "symlinks": len(entries) - len(files), "bytes": sum(row[2] for row in files),
        "manifest_sha256": digest.hexdigest(),
    }


def sqlite_difference(path: Path | None, legacy: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    if path is None or not path.is_file():
        return {"available": False, "path": str(path) if path else None}
    result: dict[str, Any] = {"available": True, "path": str(path), "tables": {}}
    conn = sqlite3.connect(f"file:{path.resolve().as_posix()}?mode=ro", uri=True)
    try:
        names = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for table in BUSINESS_TABLES:
            if table not in names:
                result["tables"][table] = {"missing": True}
                continue
            sqlite_ids = {row[0] for row in conn.execute(f'SELECT id FROM "{table}"')}
            mysql_ids = {row["id"] for row in legacy[table]}
            result["tables"][table] = {
                "sqlite_count": len(sqlite_ids), "mysql_count": len(mysql_ids),
                "only_sqlite_count": len(sqlite_ids - mysql_ids), "only_mysql_count": len(mysql_ids - sqlite_ids),
                "only_sqlite_sample": sorted(sqlite_ids - mysql_ids)[:10], "only_mysql_sample": sorted(mysql_ids - sqlite_ids)[:10],
            }
    finally:
        conn.close()
    return result


def route_rows(legacy: dict[str, list[dict[str, Any]]], mapping: dict[str, str]) -> dict[str, dict[str, list[dict[str, Any]]]]:
    operator_node = {row["id"]: mapping.get(row["name"]) for row in legacy["operators"]}
    routed: dict[str, dict[str, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    for table in ("operators", "workspaces", "sessions", "turns"):
        for row in legacy[table]:
            node = operator_node.get(row["id"] if table == "operators" else row["operator_id"])
            if node:
                routed[node][table].append(row)
    return {node: dict(tables) for node, tables in routed.items()}


def user_counts(legacy: dict[str, list[dict[str, Any]]]) -> dict[str, dict[str, int]]:
    names = {row["id"]: row["name"] for row in legacy["operators"]}
    result = {name: {table: 0 for table in BUSINESS_TABLES} for name in names.values()}
    for row in legacy["operators"]:
        result[row["name"]]["operators"] += 1
    for table in ("workspaces", "sessions", "turns"):
        for row in legacy[table]:
            result[names[row["operator_id"]]][table] += 1
    return result


def usage_summary(legacy: dict[str, list[dict[str, Any]]]) -> dict[str, dict[str, Any]]:
    names = {row["id"]: row["name"] for row in legacy["operators"]}
    result = {name: {column: 0 for column in USAGE_COLUMNS} for name in names.values()}
    for row in legacy["turns"]:
        for column in USAGE_COLUMNS:
            result[names[row["operator_id"]]][column] += row.get(column) or 0
    return result


def id_conflicts(conn, rows: dict[str, list[dict[str, Any]]]) -> dict[str, dict[str, Any]]:
    result = {}
    with conn.cursor() as cur:
        for table in BUSINESS_TABLES:
            source_ids = {row["id"] for row in rows.get(table, [])}
            if not source_ids:
                continue
            cur.execute(f"SELECT id FROM `{table}`")
            conflicts = sorted(source_ids & {row["id"] for row in cur.fetchall()})
            if conflicts:
                result[table] = {"count": len(conflicts), "sample": conflicts[:20]}
    return result


def new_root(data_root: Path, username: str) -> Path:
    return (data_root / "operators" / username).resolve()


def transformed_operator(row: dict[str, Any], runtime_data_root: Path) -> dict[str, Any]:
    root = str(new_root(runtime_data_root, row["name"]))
    return {
        "id": row["id"], "name": row["id"], "display_name": row["display_name"], "personal_root": root,
        "created_at": row["created_at"], "active": row["active"],
        "unix_user": row.get("unix_user"), "unix_uid": row.get("unix_uid"), "unix_gid": row.get("unix_gid"),
        "home_dir": str(Path(root) / "home"), "credential_mode": row.get("credential_mode") or "inherit",
        "lifecycle": row.get("lifecycle") or "active", "created_unix": row.get("created_unix") or 0,
        "workspace_quota_bytes": row.get("workspace_quota_bytes"), "updated_at": row.get("updated_at"),
    }


def transformed_workspace(row: dict[str, Any], operator: dict[str, Any], runtime_data_root: Path) -> dict[str, Any]:
    result = dict(row)
    result["path"] = str(new_root(runtime_data_root, operator["name"]) / "workspaces" / row["name"])
    return result


def insert_rows(conn, table: str, rows: list[dict[str, Any]], database: str | None = None) -> None:
    if not rows:
        return
    columns = list(rows[0])
    target = f"`{database}`.`{table}`" if database else f"`{table}`"
    with conn.cursor() as cur:
        cur.executemany(
            f"INSERT INTO {target} ({','.join(f'`{c}`' for c in columns)}) VALUES ({','.join(['%s'] * len(columns))})",
            [tuple(row.get(column) for column in columns) for row in rows],
        )


def upsert_settings(conn, rows: list[dict[str, Any]], database: str | None = None) -> None:
    if not rows:
        return
    target = f"`{database}`.platform_settings" if database else "platform_settings"
    with conn.cursor() as cur:
        cur.executemany(
            f"INSERT INTO {target}(setting_key,value_json,updated_at,updated_by) VALUES(%s,%s,%s,%s) "
            "ON DUPLICATE KEY UPDATE value_json=VALUES(value_json),updated_at=VALUES(updated_at),updated_by=VALUES(updated_by)",
            [(r["setting_key"], r["value_json"], r["updated_at"], r.get("updated_by")) for r in rows],
        )


def clear_tables(conn, tables: Iterable[str], database: str | None = None) -> None:
    prefix = f"`{database}`." if database else ""
    with conn.cursor() as cur:
        for table in tables:
            cur.execute(f"DELETE FROM {prefix}`{table}`")


@dataclass
class FileSwap:
    source: Path
    destination: Path
    stage: Path | None = None
    backup: Path | None = None
    installed: bool = False
    skipped_special: list[str] | None = None

    def prepare(self) -> None:
        self.destination.parent.mkdir(parents=True, exist_ok=True)
        self.stage = Path(tempfile.mkdtemp(prefix=f".{self.destination.name}.migrate-", dir=self.destination.parent))
        self.skipped_special = []
        for source in sorted(self.source.rglob("*")):
            relative = source.relative_to(self.source)
            target = self.stage / relative
            if source.is_symlink():
                target.parent.mkdir(parents=True, exist_ok=True)
                target.symlink_to(os.readlink(source), target_is_directory=source.is_dir())
            elif source.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                shutil.copystat(source, target, follow_symlinks=False)
            elif source.is_file():
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, target, follow_symlinks=False)
            else:
                self.skipped_special.append(relative.as_posix())

    def install(self) -> None:
        if self.stage is None:
            raise MigrationError("file swap was not prepared")
        if self.destination.exists():
            self.backup = self.destination.with_name(f".{self.destination.name}.backup-{uuid.uuid4().hex}")
            os.replace(self.destination, self.backup)
        os.replace(self.stage, self.destination)
        self.stage = None
        self.installed = True

    def rollback(self) -> None:
        if self.installed and self.destination.exists():
            shutil.rmtree(self.destination) if self.destination.is_dir() else self.destination.unlink()
        if self.backup and self.backup.exists():
            os.replace(self.backup, self.destination)
        if self.stage and self.stage.exists():
            shutil.rmtree(self.stage)

    def finish(self) -> None:
        if self.backup and self.backup.exists():
            shutil.rmtree(self.backup) if self.backup.is_dir() else self.backup.unlink()


def build_file_swaps(args, operators, mapping, node_dirs) -> list[FileSwap]:
    if not args.source_data_dir:
        return []
    source = args.source_data_dir.resolve()
    swaps = []
    for operator in operators:
        src = source / "operators" / operator["name"]
        if not src.is_dir():
            raise MigrationError(f"operator directory missing: {src}")
        swaps.append(FileSwap(src, new_root(node_dirs[mapping[operator["name"]]], operator["name"])))
    releases = source / "client-releases"
    if releases.exists():
        if not args.cp_data_dir:
            raise MigrationError("--cp-data-dir is required for client-releases")
        swaps.append(FileSwap(releases, args.cp_data_dir.resolve() / "client-releases"))
    secrets = source / "secrets"
    if secrets.exists():
        for node in args.secrets_node:
            if node not in node_dirs:
                raise MigrationError(f"unknown --secrets-node: {node}")
            swaps.append(FileSwap(secrets, node_dirs[node] / "secrets"))
    return swaps


def collect_plan(args) -> tuple[dict[str, Any], dict[str, Any]]:
    mapping = parse_pairs(args.map, "--map")
    node_dsns = {name: MysqlDsn.parse(value) for name, value in parse_pairs(args.node_dsn, "--node-dsn").items()}
    node_dirs = {name: Path(value).resolve() for name, value in parse_pairs(args.node_data_dir, "--node-data-dir").items()}
    runtime_dirs = {name: Path(value) for name, value in parse_pairs(args.node_runtime_data_dir, "--node-runtime-data-dir").items()}
    for name in node_dsns:
        runtime_dirs.setdefault(name, Path("/data"))
    legacy_dsn, cp_dsn = MysqlDsn.parse(args.legacy_dsn), MysqlDsn.parse(args.cp_dsn)
    conns = {"legacy": legacy_dsn.connect(), "cp": cp_dsn.connect(), **{f"node:{n}": d.connect() for n, d in node_dsns.items()}}
    try:
        schema = {
            "legacy": validate_schema(conns["legacy"], legacy_dsn.database, LEGACY_TABLES),
            "control_plane": validate_schema(conns["cp"], cp_dsn.database, CP_TABLES),
            "nodes": {n: validate_schema(conns[f"node:{n}"], d.database, NODE_TABLES) for n, d in node_dsns.items()},
        }
        target_foreign_keys = {
            "control_plane": validate_foreign_keys(conns["cp"], cp_dsn.database, EXPECTED_FKS["control_plane"]),
            "nodes": {n: validate_foreign_keys(conns[f"node:{n}"], d.database, EXPECTED_FKS["node"]) for n, d in node_dsns.items()},
        }
        if schema["legacy"]:
            raise MigrationError(f"legacy schema invalid: {schema['legacy']}")
        legacy = {table: fetch_all(conns["legacy"], table) for table in LEGACY_TABLES}
        actual_legacy_tables = table_columns(conns["legacy"], legacy_dsn.database)
        routed = route_rows(legacy, mapping)
        names = {row["name"] for row in legacy["operators"]}
        with conns["cp"].cursor() as cur:
            cur.execute("SELECT id FROM nodes")
            cp_nodes = {row["id"] for row in cur.fetchall()}
            cur.execute("SELECT id FROM users")
            cp_user_ids = {row["id"] for row in cur.fetchall()}
        mapping_validation = {
            "unmapped_users": sorted(names - mapping.keys()), "unknown_users": sorted(mapping.keys() - names),
            "unknown_nodes": sorted(set(mapping.values()) - node_dsns.keys()),
            "missing_cp_nodes": sorted(set(mapping.values()) - cp_nodes),
            "nodes_without_data_dir": sorted(set(mapping.values()) - node_dirs.keys()) if args.source_data_dir else [],
        }
        password = {row["name"]: password_status(row, args.password_env_prefix) for row in legacy["operators"]}
        cp_counts = table_counts(conns["cp"], CP_COUNT_TABLES)
        node_counts = {n: table_counts(conns[f"node:{n}"], NODE_COUNT_TABLES) for n in node_dsns}
        nonempty = {
            "control_plane": {k: v for k, v in cp_counts.items() if k not in {"schema_meta", "nodes", "node_credentials"} and v},
            "nodes": {n: {k: v for k, v in counts.items() if v} for n, counts in node_counts.items()},
        }
        cp_conflicts = sorted({row["id"] for row in legacy["operators"]} & cp_user_ids)
        conflicts = {"control_plane_user_ids": {"count": len(cp_conflicts), "sample": cp_conflicts[:20]}, "nodes": {n: id_conflicts(conns[f"node:{n}"], routed.get(n, {})) for n in node_dsns}}
        source = args.source_data_dir.resolve() if args.source_data_dir else None
        files = {
            "source": manifest(source),
            "operators": {row["name"]: manifest(source / "operators" / row["name"] if source else None) for row in legacy["operators"]},
            "client_releases": manifest(source / "client-releases" if source else None),
            "secrets": manifest(source / "secrets" if source else None),
        }
        fk_issues = orphan_checks(legacy)
        blockers = []
        same_target_server = all(
            (dsn.host, dsn.port, dsn.user, dsn.password) == (cp_dsn.host, cp_dsn.port, cp_dsn.user, cp_dsn.password)
            for dsn in node_dsns.values()
        )
        if schema["control_plane"] or any(schema["nodes"].values()): blockers.append("target_schema_invalid")
        if not target_foreign_keys["control_plane"]["ok"] or any(not item["ok"] for item in target_foreign_keys["nodes"].values()): blockers.append("target_foreign_keys_invalid")
        if not same_target_server: blockers.append("target_databases_not_on_same_mysql")
        if any(mapping_validation.values()): blockers.append("mapping_invalid")
        if fk_issues: blockers.append("legacy_foreign_keys_invalid")
        if not all(status["ready"] for status in password.values()): blockers.append("password_missing_or_invalid")
        if (nonempty["control_plane"] or any(nonempty["nodes"].values())) and not args.replace_development: blockers.append("target_not_empty")
        if (cp_conflicts or any(conflicts["nodes"].values())) and not args.replace_development: blockers.append("id_conflict")
        if source and not files["source"]["available"]: blockers.append("source_data_unavailable")
        settings = legacy["platform_settings"]
        cp_settings = [row for row in settings if row["setting_key"] == "client.releases"]
        node_settings = [row for row in settings if row["setting_key"] != "client.releases"]
        report = {
            "tool": "migrate_legacy_multinode", "generated_at": utc_now(), "mode": "apply" if args.apply else "dry-run",
            "ready_to_apply": not blockers, "blockers": sorted(set(blockers)),
            "connections": {"legacy": legacy_dsn.public(), "control_plane": cp_dsn.public(), "nodes": {n: d.public() for n, d in node_dsns.items()}},
            "mapping": mapping, "mapping_validation": mapping_validation, "schema_validation": schema,
            "target_foreign_key_validation": target_foreign_keys,
            "foreign_key_validation": {"ok": not fk_issues, "issues": fk_issues}, "password_status": password,
            "target_state": {"counts": {"control_plane": cp_counts, "nodes": node_counts}, "nonempty": nonempty, "id_conflicts": conflicts},
            "plan": {
                "users": len(legacy["operators"]), "per_user_counts": user_counts(legacy), "usage_sums": usage_summary(legacy),
                "node_table_counts": {n: {t: len(rows) for t, rows in tables.items()} for n, tables in routed.items()},
                "operator_projection": {
                    "name": "user_id",
                    "post_apply_check": "provision_and_doctor_via_control_plane",
                },
                "settings": {"control_plane": [r["setting_key"] for r in cp_settings], "each_node": [r["setting_key"] for r in node_settings]},
                "excluded": {t: len(fetch_all(conns["legacy"], t)) if t in actual_legacy_tables else 0 for t in ("tokens", "claims")},
            },
            "files": files, "sqlite_difference": sqlite_difference(args.sqlite, legacy),
        }
        context = {"legacy": legacy, "routed": routed, "mapping": mapping, "node_dsns": node_dsns, "node_dirs": node_dirs, "runtime_dirs": runtime_dirs, "cp_dsn": cp_dsn, "cp_settings": cp_settings, "node_settings": node_settings}
        return report, context
    finally:
        for conn in conns.values(): conn.close()


def hash_password(plaintext: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.scrypt(plaintext.encode(), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt$16384$8$1${salt.hex()}${digest.hex()}"


def verify_applied(context, swaps: list[FileSwap]) -> dict[str, Any]:
    cp = context["cp_dsn"].connect()
    nodes = {name: dsn.connect() for name, dsn in context["node_dsns"].items()}
    try:
        expected_users = {row["id"] for row in context["legacy"]["operators"]}
        with cp.cursor() as cur:
            cur.execute("SELECT id FROM users")
            actual_users = {row["id"] for row in cur.fetchall()}
            cur.execute("SELECT user_id,node_id FROM user_node_assignments")
            actual_assignments = {row["user_id"]: row["node_id"] for row in cur.fetchall()}
        database = {
            "control_plane_users_match": actual_users == expected_users,
            "assignments_match": actual_assignments == {row["id"]: context["mapping"][row["name"]] for row in context["legacy"]["operators"]},
            "nodes": {},
        }
        for node, conn in nodes.items():
            routed = context["routed"].get(node, {})
            checks = {}
            with conn.cursor() as cur:
                for table in BUSINESS_TABLES:
                    cur.execute(f"SELECT COUNT(*) AS n FROM `{table}`")
                    checks[table] = {"expected": len(routed.get(table, [])), "actual": int(cur.fetchone()["n"])}
                cur.execute("SELECT name FROM operators")
                operator_rows = cur.fetchall()
                checks["operator_names_are_user_ids"] = {row["name"] for row in operator_rows} == {row["id"] for row in routed.get("operators", [])}
            database["nodes"][node] = checks
        files = [
            {
                "source": manifest(swap.source),
                "destination": manifest(swap.destination),
                "skipped_special": swap.skipped_special or [],
            }
            for swap in swaps
        ]
        files_match = all(item["source"]["manifest_sha256"] == item["destination"]["manifest_sha256"] for item in files)
        counts_match = all(
            value["expected"] == value["actual"]
            for checks in database["nodes"].values()
            for key, value in checks.items() if key in BUSINESS_TABLES
        )
        projection_match = all(
            checks["operator_names_are_user_ids"]
            for checks in database["nodes"].values()
        )
        ok = database["control_plane_users_match"] and database["assignments_match"] and counts_match and projection_match and files_match
        return {"ok": ok, "database": database, "files_match": files_match, "file_manifests": files}
    finally:
        cp.close()
        for conn in nodes.values(): conn.close()


READINESS_METHODS = (
    ("provision", "admin_operator_node_provision"),
    ("doctor", "admin_operator_node_doctor"),
)


def control_plane_rpc(cp_url: str, admin_token: str, method: str, params: dict[str, Any]) -> Any:
    request = urllib.request.Request(
        f"{cp_url.rstrip('/')}/rpc",
        data=json.dumps({"method": method, "params": params}).encode("utf-8"),
        headers={"Authorization": f"Bearer {admin_token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return json.load(response).get("result")
    except urllib.error.HTTPError as exc:
        raise MigrationError(f"{method} HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')}") from exc


def run_node_readiness(context, cp_url: str, admin_token: str) -> dict[str, Any]:
    """迁移落库后经控制面 Admin API 让每个账号的归属节点补 OS 目录并体检。"""
    results: dict[str, list[dict[str, Any]]] = {}
    for node in sorted(context["node_dsns"]):
        results[node] = []
        for operator in context["routed"].get(node, {}).get("operators", []):
            for action, method in READINESS_METHODS:
                try:
                    payload = control_plane_rpc(cp_url, admin_token, method, {"user_id": operator["id"]})
                    result = {
                        "operator_id": operator["id"], "action": action,
                        "ok": isinstance(payload, dict) and payload.get("ok") is True, "result": payload,
                    }
                except (MigrationError, OSError, ValueError) as exc:
                    result = {"operator_id": operator["id"], "action": action, "ok": False, "error": str(exc)}
                results[node].append(result)
    return {"ok": all(item["ok"] for items in results.values() for item in items), "nodes": results}


def apply_migration(args, report, context) -> dict[str, Any]:
    if not args.map:
        raise MigrationError("--apply requires explicit --map entries")
    if report["blockers"]:
        raise MigrationError("apply blocked: " + ", ".join(report["blockers"]))
    if not args.cp_url:
        raise MigrationError("--apply requires --cp-url for post-apply provision/doctor")
    admin_token = os.environ.get("AWB_ADMIN_TOKEN", "").strip()
    if not admin_token:
        raise MigrationError("--apply requires AWB_ADMIN_TOKEN for the control-plane Admin API")
    conn = context["cp_dsn"].connect()
    swaps = build_file_swaps(args, context["legacy"]["operators"], context["mapping"], context["node_dirs"])
    try:
        for swap in swaps: swap.prepare()
        conn.begin()
        cp_database = context["cp_dsn"].database
        if args.replace_development:
            clear_tables(conn, CP_REPLACE_TABLES, cp_database)
            for dsn in context["node_dsns"].values(): clear_tables(conn, NODE_REPLACE_TABLES, dsn.database)
        now = utc_now()
        users, assignments = [], []
        for row in context["legacy"]["operators"]:
            status = report["password_status"][row["name"]]
            password_hash = row.get("password_hash") if status["stored_hash_valid"] else hash_password(os.environ[status["replacement_env"]])
            users.append({"id": row["id"], "username": row["name"], "display_name": row["display_name"], "password_hash": password_hash, "active": row["active"], "created_at": row["created_at"], "updated_at": row.get("updated_at") or row["created_at"]})
            assignments.append({"user_id": row["id"], "node_id": context["mapping"][row["name"]], "revision": 1, "assigned_at": now, "updated_at": now})
        insert_rows(conn, "users", users, cp_database)
        insert_rows(conn, "user_node_assignments", assignments, cp_database)
        upsert_settings(conn, context["cp_settings"], cp_database)
        operators = {row["id"]: row for row in context["legacy"]["operators"]}
        for node, dsn in context["node_dsns"].items():
            routed, runtime_root = context["routed"].get(node, {}), context["runtime_dirs"][node]
            insert_rows(conn, "operators", [transformed_operator(row, runtime_root) for row in routed.get("operators", [])], dsn.database)
            insert_rows(conn, "workspaces", [transformed_workspace(row, operators[row["operator_id"]], runtime_root) for row in routed.get("workspaces", [])], dsn.database)
            for table in ("sessions", "turns"):
                insert_rows(conn, table, routed.get(table, []), dsn.database)
            upsert_settings(conn, context["node_settings"], dsn.database)
        for swap in swaps: swap.install()
        precommit = {
            "control_plane": table_counts(conn, ("users", "user_node_assignments"), cp_database),
            "nodes": {node: table_counts(conn, BUSINESS_TABLES, dsn.database) for node, dsn in context["node_dsns"].items()},
            "files_match": all(manifest(swap.source)["manifest_sha256"] == manifest(swap.destination)["manifest_sha256"] for swap in swaps),
        }
        if precommit["control_plane"] != {"users": len(users), "user_node_assignments": len(assignments)}:
            raise MigrationError(f"pre-commit control-plane validation failed: {precommit}")
        for node, counts in precommit["nodes"].items():
            expected = {table: len(context["routed"].get(node, {}).get(table, [])) for table in BUSINESS_TABLES}
            if counts != expected:
                raise MigrationError(f"pre-commit node validation failed for {node}: {counts} != {expected}")
        if not precommit["files_match"]:
            raise MigrationError("pre-commit file manifest validation failed")
        conn.commit()
    except Exception:
        try: conn.rollback()
        except Exception: pass
        for swap in reversed(swaps):
            try: swap.rollback()
            except Exception: pass
        raise
    finally:
        conn.close()
    cleanup_warnings = []
    for swap in swaps:
        try:
            swap.finish()
        except Exception as exc:
            cleanup_warnings.append({"path": str(swap.backup), "error": str(exc)})
    try:
        verification = verify_applied(context, swaps)
    except Exception as exc:
        report.update({
            "ok": False, "status": "committed_not_ready", "applied_at": utc_now(),
            "verification": {"ok": False, "error": str(exc), "error_type": type(exc).__name__},
        })
        return report
    if not verification["ok"]:
        report.update({"ok": False, "status": "committed_not_ready", "applied_at": utc_now(), "verification": verification})
        return report
    readiness = run_node_readiness(context, args.cp_url, admin_token)
    verification["precommit"] = precommit
    verification["cleanup_warnings"] = cleanup_warnings
    verification["readiness"] = readiness
    report["applied_at"] = utc_now()
    report["verification"] = verification
    report["ok"] = readiness["ok"]
    report["status"] = "completed" if readiness["ok"] else "committed_not_ready"
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy-dsn", default="mysql://root:awbroot@127.0.0.1:13306/awb")
    parser.add_argument("--cp-dsn", default="mysql://root:awbroot@127.0.0.1:3306/kwork_control")
    parser.add_argument("--node-dsn", action="append", required=True, metavar="NODE=DSN")
    parser.add_argument("--map", action="append", default=[], metavar="USER=NODE")
    parser.add_argument("--sqlite", type=Path, default=Path("data/awb.sqlite3"))
    parser.add_argument("--source-data-dir", type=Path)
    parser.add_argument("--cp-data-dir", type=Path)
    parser.add_argument("--node-data-dir", action="append", default=[], metavar="NODE=DIR")
    parser.add_argument("--node-runtime-data-dir", action="append", default=[], metavar="NODE=DIR")
    parser.add_argument("--cp-url", help="control-plane base URL; --apply provisions + doctors every migrated user through its Admin API (token from AWB_ADMIN_TOKEN)")
    parser.add_argument("--secrets-node", action="append", default=[], metavar="NODE")
    parser.add_argument("--password-env-prefix", default="AWB_MIGRATE_PASSWORD_")
    parser.add_argument("--report", type=Path)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--replace-development", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        report, context = collect_plan(args)
        if args.apply: report = apply_migration(args, report, context)
        code = 0 if report.get("status") != "committed_not_ready" else 2
    except Exception as exc:
        report = {"tool": "migrate_legacy_multinode", "mode": "apply" if args.apply else "dry-run", "ok": False, "error": str(exc), "error_type": type(exc).__name__}
        code = 2
    output = json.dumps(report, ensure_ascii=False, indent=2, default=str)
    print(output)
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(output + "\n", encoding="utf-8")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
