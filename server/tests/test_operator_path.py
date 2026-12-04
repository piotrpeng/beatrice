from __future__ import annotations

import io
import tempfile
from pathlib import Path
from unittest import mock

import pytest

from awb_common.config import Settings
from awb_common.store.types import Operator
from awb_node.session import operator_path


def _operator(root: Path, name: str) -> Operator:
    personal = root / name
    return Operator(
        id=f"op_{name}",
        name=name,
        display_name=name.title(),
        personal_root=str(personal),
        created_at="2026-01-01T00:00:00+00:00",
        active=True,
        unix_user=f"awb_{name}",
        unix_uid=30001 if name == "alice" else 30002,
        unix_gid=30001 if name == "alice" else 30002,
        home_dir=str(personal / "home"),
        credential_mode="inherit",
        lifecycle="active",
        created_unix=True,
    )


class _Proc:
    def __init__(self) -> None:
        self.stdout = io.BytesIO()
        self.stderr = io.BytesIO()


def _payload(path: str, noise: bytes = b"") -> bytes:
    return noise + operator_path._MARKER + path.encode() + b"\x00"


def test_parse_path_ignores_rc_noise_and_rejects_controls() -> None:
    assert operator_path._parse_path(_payload("/alice/bin:/usr/bin", b"banner\n")) == (
        "/alice/bin:/usr/bin"
    )
    with pytest.raises(RuntimeError):
        operator_path._parse_path(_payload("/alice/bin\n/usr/bin"))
    with pytest.raises(RuntimeError):
        operator_path._parse_path(_payload("x" * (operator_path._MAX_PATH_BYTES + 1)))


def test_probe_env_never_exposes_engine_credentials() -> None:
    home = Path("/data/operators/alice/home")
    baseline = {
        "PATH": "/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "ANTHROPIC_API_KEY": "secret",
        "CLAUDE_CODE_OAUTH_TOKEN": "secret",
        "XDT_CODEX_API_KEY": "secret",
        "AWB_OAUTH_REFRESH_SECRET": "secret",
    }
    env = operator_path._probe_env(baseline, unix_user="awb_alice", home=home)
    assert env == {
        "PATH": "/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "HOME": str(home),
        "USER": "awb_alice",
        "LOGNAME": "awb_alice",
        "TMPDIR": str(home / "tmp"),
        "TERM": "dumb",
    }


def test_resolver_is_per_operator_and_invalidates_when_bashrc_changes(monkeypatch) -> None:
    operator_path._PATH_CACHE.clear()
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        alice = _operator(root, "alice")
        bob = _operator(root, "bob")
        for op in (alice, bob):
            home = Path(op.home_dir)
            home.mkdir(parents=True)
            (home / ".bashrc").write_text(f"export PATH=/{op.name}/bin:$PATH\n", encoding="utf-8")

        calls: list[str] = []

        def fake_spawn(_settings, op, _cmd, **kwargs):
            calls.append(op.id)
            assert "ANTHROPIC_API_KEY" not in kwargs["env"]
            return _Proc()

        paths = {
            alice.id: "/alice/bin:/usr/bin:/bin",
            bob.id: "/bob/bin:/usr/bin:/bin",
        }
        monkeypatch.setattr(operator_path, "ensure_os_tree", lambda *_args: None)
        monkeypatch.setattr(operator_path, "spawn_as_operator", fake_spawn)
        monkeypatch.setattr(
            operator_path,
            "_read_bounded",
            lambda proc, _streams: _payload(paths[calls[-1]], b"rc banner\n"),
        )
        settings = Settings(isolation_env_anthropic_prefix=False)

        assert operator_path.resolve_operator_path(settings, alice) == paths[alice.id]
        assert operator_path.resolve_operator_path(settings, bob) == paths[bob.id]
        assert operator_path.resolve_operator_path(settings, alice) == paths[alice.id]
        assert calls == [alice.id, bob.id]

        (Path(alice.home_dir) / ".bashrc").write_text(
            "export PATH=/alice-v2/bin:$PATH\n# changed size\n", encoding="utf-8"
        )
        paths[alice.id] = "/alice-v2/bin:/usr/bin:/bin"
        assert operator_path.resolve_operator_path(settings, alice) == paths[alice.id]
        assert calls == [alice.id, bob.id, alice.id]


def test_resolver_failure_falls_back_without_caching(monkeypatch) -> None:
    operator_path._PATH_CACHE.clear()
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        op = _operator(root, "alice")
        Path(op.home_dir).mkdir(parents=True)
        monkeypatch.setenv("PATH", "/safe/base")
        monkeypatch.setattr(operator_path, "ensure_os_tree", lambda *_args: None)
        monkeypatch.setattr(
            operator_path,
            "spawn_as_operator",
            mock.Mock(side_effect=RuntimeError("spawn failed")),
        )
        settings = Settings(isolation_env_anthropic_prefix=False)

        assert operator_path.resolve_operator_path(settings, op) == "/safe/base"
        assert operator_path.resolve_operator_path(settings, op) == "/safe/base"
        assert operator_path.spawn_as_operator.call_count == 2
