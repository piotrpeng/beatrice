#!/usr/bin/env python3
"""Migrate legacy platform_settings into Control Plane runtime.config."""
from __future__ import annotations

import argparse
import hashlib
import json
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

import pymysql
from pymysql.cursors import DictCursor


KEY_MAP = {
    "engine_auth.mode": "auth_mode",
    "gateway.base_url": "gateway_base_url",
    "gateway.api_key": "gateway_api_key",
    "gateway.default_model": "gateway_default_model",
    "subscription.default_model": "subscription_default_model",
    "models.overrides": "model_overrides",
    # 会话空闲时长是引擎中立的 sessions_idle_ms(Claude/Codex 共用);旧的条数上限与回收间隔没有对应新键,不迁移。
    "ccmgr.session_idle_ms": "sessions_idle_ms",
    "upload.max_bytes": "upload_max_bytes",
    "workspace.quota_enabled": "workspace_quota_enabled",
    "workspace.quota_bytes": "workspace_quota_bytes",
    "gitlab.base_url": "gitlab_base_url",
    "gitlab.project_path": "gitlab_project_path",
    "gitlab.token": "gitlab_token",
}
DEFAULTS = {
    "auth_mode": "gateway", "gateway_base_url": None, "gateway_api_key": None,
    "gateway_default_model": "deepseek-v4-flash", "subscription_default_model": "claude-sonnet-4-5",
    "model_overrides": {}, "sessions_idle_ms": 1_800_000,
    "upload_max_bytes": 500 * 1024 * 1024, "workspace_quota_enabled": False,
    "workspace_quota_bytes": 5 * 1024 * 1024 * 1024, "gitlab_base_url": "",
    "gitlab_project_path": "", "gitlab_token": None,
}
SECRETS = {"gateway_api_key", "gitlab_token"}


def connect(dsn: str):
    parsed = urlparse(dsn)
    database = unquote(parsed.path.lstrip("/"))
    if parsed.scheme != "mysql" or not parsed.hostname or not parsed.username or parsed.password is None or not database:
        raise ValueError("DSN must be mysql://user:password@host/database")
    return pymysql.connect(host=parsed.hostname, port=parsed.port or 3306, user=unquote(parsed.username), password=unquote(parsed.password), database=database, charset="utf8mb4", cursorclass=DictCursor, autocommit=False)


def decode(raw: Any) -> Any:
    value = json.loads(raw) if isinstance(raw, str) else deepcopy(raw)
    if isinstance(value, dict):
        if "value" in value: return value["value"]
        if "mode" in value: return value["mode"]
    return value


def nonempty(value: Any) -> bool:
    return value not in (None, "", {}, [])


def fingerprint(value: Any) -> str:
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
    return hashlib.sha256(raw.encode()).hexdigest()


def summarize(field: str, value: Any) -> Any:
    if field in SECRETS:
        text = str(value or "")
        return {"configured": bool(text), "length": len(text), "sha256": hashlib.sha256(text.encode()).hexdigest()[:12] if text else None}
    if isinstance(value, dict): return {k: summarize(k, v) for k, v in value.items()}
    return value


def merge(current: dict[str, Any], legacy: dict[str, Any], *, overwrite: bool, keep_conflicts: bool):
    result = deepcopy(current)
    settings = deepcopy(result.get("settings") or {})
    conflicts, changed = [], []
    for field, old in legacy.items():
        if field == "model_overrides":
            merged = deepcopy(settings.get(field) or {})
            for model, override in (old or {}).items():
                if model not in merged:
                    merged[model] = deepcopy(override); changed.append(field)
                else:
                    for key, value in override.items():
                        existing = merged[model].get(key)
                        if existing == value: continue
                        if not nonempty(existing) or overwrite:
                            merged[model][key] = deepcopy(value); changed.append(field)
                        else: conflicts.append(f"{field}.{model}.{key}")
            settings[field] = merged
            continue
        existing = settings.get(field)
        if existing == old or not nonempty(old): continue
        if not nonempty(existing) or existing == DEFAULTS.get(field) or overwrite:
            settings[field] = deepcopy(old); changed.append(field)
        else: conflicts.append(field)
    result.update(revision=int(current.get("revision") or 0) + 1, settings=settings, updated_at=datetime.now(timezone.utc).isoformat(timespec="seconds"))
    blockers = [] if not conflicts or keep_conflicts or overwrite else ["current_runtime_conflict"]
    return result, sorted(set(conflicts)), sorted(set(changed)), blockers


def plan(source, cp, *, overwrite=False, keep_conflicts=False):
    with source.cursor() as cur:
        cur.execute("SELECT setting_key,value_json FROM platform_settings ORDER BY setting_key")
        rows = list(cur.fetchall())
    legacy = {KEY_MAP[row["setting_key"]]: decode(row["value_json"]) for row in rows if row["setting_key"] in KEY_MAP}
    with cp.cursor() as cur:
        cur.execute("SELECT value_json FROM platform_settings WHERE setting_key='runtime.config'")
        row = cur.fetchone()
    current = decode(row["value_json"]) if row else {"revision": 0, "settings": {}}
    desired, conflicts, changed, blockers = merge(current, legacy, overwrite=overwrite, keep_conflicts=keep_conflicts)
    report = {"tool": "migrate_legacy_global_settings", "mode": "dry-run", "ready_to_apply": not blockers, "blockers": blockers, "conflicts": conflicts, "changed_fields": changed, "revision": {"current": current.get("revision", 0), "desired": desired["revision"]}, "source_fingerprint": fingerprint(rows), "current_fingerprint": fingerprint(current), "desired_settings": summarize("settings", desired["settings"])}
    return report, rows, current, desired


def apply(source, cp, rows, current, desired):
    try:
        source.begin(); cp.begin()
        with source.cursor() as cur:
            cur.execute("SELECT setting_key,value_json FROM platform_settings ORDER BY setting_key FOR UPDATE")
            locked = list(cur.fetchall())
        with cp.cursor() as cur:
            cur.execute("SELECT value_json FROM platform_settings WHERE setting_key='runtime.config' FOR UPDATE")
            row = cur.fetchone(); locked_current = decode(row["value_json"]) if row else {"revision": 0, "settings": {}}
            if fingerprint(locked) != fingerprint(rows) or fingerprint(locked_current) != fingerprint(current): raise RuntimeError("configuration changed after dry-run")
            now = datetime.now(timezone.utc).isoformat(timespec="seconds"); desired = {**desired, "updated_at": now}
            payload = json.dumps(desired, separators=(",", ":"), ensure_ascii=False)
            cur.execute("INSERT INTO platform_settings(setting_key,value_json,updated_at,updated_by) VALUES('runtime.config',%s,%s,'legacy-settings-migration') ON DUPLICATE KEY UPDATE value_json=VALUES(value_json),updated_at=VALUES(updated_at),updated_by=VALUES(updated_by)", (payload, now))
            cur.execute("UPDATE nodes SET desired_config_revision=%s,config_sync_status='pending',config_sync_error=NULL,updated_at=%s", (desired["revision"], now))
        cp.commit(); source.commit()
        return {"ok": True, "revision": desired["revision"], "fingerprint": fingerprint(desired)}
    except Exception:
        cp.rollback(); source.rollback(); raise


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-dsn", required=True); parser.add_argument("--cp-dsn", required=True)
    parser.add_argument("--apply", action="store_true"); parser.add_argument("--allow-overwrite-current", action="store_true"); parser.add_argument("--keep-current-conflicts", action="store_true"); parser.add_argument("--report", type=Path)
    args=parser.parse_args(argv); source=connect(args.source_dsn); cp=connect(args.cp_dsn)
    try:
        report, rows, current, desired=plan(source, cp, overwrite=args.allow_overwrite_current, keep_conflicts=args.keep_current_conflicts); report["mode"]="apply" if args.apply else "dry-run"
        if args.apply:
            if report["blockers"]: raise RuntimeError("apply blocked: " + ", ".join(report["blockers"]))
            report["apply"]=apply(source, cp, rows, current, desired)
    finally: source.close(); cp.close()
    text=json.dumps(report, ensure_ascii=False, indent=2); print(text)
    if args.report: args.report.write_text(text+"\n", encoding="utf-8")
    return 0


if __name__ == "__main__": raise SystemExit(main())
