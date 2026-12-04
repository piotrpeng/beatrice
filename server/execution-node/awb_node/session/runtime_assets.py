"""Project only the employee customization files consumed by scoped engines."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from awb_common.fs_identity import as_operator
from awb_common.ownership import open_operator_dir, read_operator_file, replace_operator_file


@dataclass(frozen=True)
class UserRuntimeSettings:
    claude_role: bytes | None = None
    codex_role: bytes | None = None
    claude_plugins: tuple[tuple[str, bool], ...] = ()
    claude_registry: bytes | None = None
    codex_plugins: tuple[tuple[str, bool], ...] = ()
    codex_hooks: tuple[tuple[str, str], ...] = ()

    @classmethod
    def read(cls, operator: Any, target_home: Path) -> UserRuntimeSettings:
        from awb_node.workspace import fs

        source_home = Path(operator.personal_root) / "home"
        if not source_home.is_dir() or source_home.is_symlink():
            return cls()
        uid, gid = operator.unix_uid, operator.unix_gid
        with as_operator(uid, gid):
            claude = fs._claude_settings_json_path(source_home)
            enabled = _json_object(_read(source_home, claude)).get("enabledPlugins")
            claude_plugins = tuple(sorted((key, value) for key, value in enabled.items()
                                         if isinstance(value, bool))) if isinstance(enabled, dict) else ()
            codex = _read(source_home, fs._codex_config_toml_path(source_home)) or b""
            config = codex.decode("utf-8", errors="replace")
            codex_plugins = fs._config_plugins_map(config)
            codex_hooks = fs.read_codex_hook_trust(source_home, text=config)
            claude_role = _read(source_home, claude.with_name("CLAUDE.md"))
            if claude_role is None:
                claude_role = _read(source_home, source_home / ".claude" / "CLAUDE.md")
            codex_role = _read(source_home, source_home / ".codex" / "AGENTS.md")
            registry = _claude_registry(source_home, target_home)
        return cls(claude_role, codex_role, claude_plugins, registry, tuple(sorted(codex_plugins.items())),
                   tuple(sorted((key, value) for key, value in codex_hooks.items()
                                if codex_plugins.get(key.partition(":")[0], False))))

    def apply_claude(self, home: Path, operator: Any) -> None:
        from awb_node.workspace import fs

        settings_path = fs._claude_settings_json_path(home)
        data = _json_object(_read(home, settings_path))
        if self.claude_plugins:
            data["enabledPlugins"] = dict(self.claude_plugins)
        else:
            data.pop("enabledPlugins", None)
        _write(home, settings_path, json.dumps(data).encode(), operator)
        _write(home, settings_path.with_name("CLAUDE.md"), self.claude_role, operator)
        _write(home, home / ".claude" / "plugins" / "installed_plugins.json", self.claude_registry, operator)

    def apply_codex(self, home: Path, operator: Any, disabled_paths: tuple[str, ...]) -> None:
        from awb_common.engine import codex_auth
        from awb_node.workspace import fs

        _write(home, home / ".codex" / "AGENTS.md", self.codex_role, operator)
        projection = home.parent / "codex-user-preferences.json"
        previous = _json_object(projection.read_bytes() if projection.exists() else None)
        plugins = {key: value for key, value in self.codex_plugins if "\n" not in key and "\r" not in key}
        hooks = {key: value for key, value in self.codex_hooks
                 if not any(char in key or char in value for char in "\r\n")}
        applied = {
            "plugins": sorted(set(previous.get("plugins", ())) | plugins.keys()),
            "hooks": sorted(set(previous.get("hooks", ())) | hooks.keys()),
            "skills": sorted(set(previous.get("skills", ())) | set(disabled_paths)),
        }
        if applied != previous:
            # Keep a journal of every table owned by this projection so a
            # failed config write or a later revocation can be retried.
            codex_auth._atomic_write(projection, json.dumps(applied), uid=0, gid=0, mode=0o600)
        initial = fs._read_codex_config_toml(home)
        text = initial
        for key in applied["plugins"]:
            header = f"[plugins.{fs._toml_basic_string(key)}]"
            text = _remove_inline_plugin(text, key)
            if key in plugins:
                text = fs._toml_set_in_table(text, header, "enabled", "true" if plugins[key] else "false")
            else:
                text = fs._toml_remove_table(text, header)
        for key in applied["hooks"]:
            header = f"[hooks.state.{fs._toml_basic_string(key)}]"
            if key in hooks:
                text = fs._toml_set_in_table(text, header, "trusted_hash", fs._toml_basic_string(hooks[key]))
            else:
                text = fs._toml_remove_table(text, header)
        for path in applied["skills"]:
            text = fs._toml_drop_skill_config(text, path)
        for path in disabled_paths:
            text += f"\n[[skills.config]]\npath = {fs._toml_basic_string(path)}\nenabled = false\n"
        if text != initial:
            fs.write_codex_config_toml(home, text, owner_uid=operator.unix_uid, owner_gid=operator.unix_gid)


def _remove_inline_plugin(text: str, key: str) -> str:
    from awb_node.workspace import fs

    lines = text.splitlines()
    span = fs._toml_table_span(lines, "[plugins]")
    if span is None:
        return text
    start, end = span
    for index in range(start + 1, end):
        if fs._toml_key_lhs_matches(lines[index], key):
            del lines[index]
            return "\n".join(lines) + "\n"
    return text


def _read(home: Path, path: Path) -> bytes | None:
    try:
        parent = open_operator_dir(home, path.relative_to(home).parts[:-1], uid=None, gid=None, create=False)
    except OSError:
        return None
    try:
        return read_operator_file(parent, path.name)
    finally:
        os.close(parent)


def _json_object(raw: bytes | None) -> dict[str, Any]:
    try:
        data = json.loads(raw) if raw else {}
    except (ValueError, UnicodeDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _write(home: Path, path: Path, data: bytes | None, operator: Any) -> None:
    uid, gid = operator.unix_uid, operator.unix_gid
    parent = open_operator_dir(home, path.relative_to(home).parts[:-1], uid=uid, gid=gid)
    try:
        if data is None:
            try:
                os.unlink(path.name, dir_fd=parent)
            except FileNotFoundError:
                pass
        elif read_operator_file(parent, path.name) != data:
            replace_operator_file(parent, path.name, data, uid=uid, gid=gid, mode=0o600)
    finally:
        os.close(parent)


def _claude_registry(source_home: Path, target_home: Path) -> bytes | None:
    relative = Path(".claude/plugins")
    ledger = source_home / relative / "installed_plugins.json"
    raw = _json_object(_read(source_home, ledger))
    plugins = raw.get("plugins")
    if not isinstance(plugins, dict):
        return None
    cache = source_home / relative / "cache"
    selected: dict[str, list[dict]] = {}
    for key, values in plugins.items():
        for value in values if isinstance(values, list) else (values,):
            if not isinstance(value, dict) or value.get("scope") not in (None, "user"):
                continue
            path = value.get("installPath")
            if not isinstance(path, str):
                continue
            path = Path(path)
            if (not path.is_relative_to(cache) or len(path.relative_to(cache).parts) != 3
                    or path.resolve() != path or not path.is_dir()):
                continue
            entry = {name: value[name] for name in ("version", "installedAt", "lastUpdated")
                     if isinstance(value.get(name), str)}
            entry.update(installPath=str(target_home / path.relative_to(source_home)), scope="user")
            selected.setdefault(key, []).append(entry)
    return json.dumps({"version": 2, "plugins": selected}).encode() if selected else None
