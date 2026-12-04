#!/usr/bin/env python3
"""插件 RPC 的引擎分流：codex 推热生效，Claude 一行都不碰。

背景：codex 把「插件开没开」和「hook 信不信任」都记在 ``$CODEX_HOME/config.toml``
里，而那份文件是平台只读挂载进去的计量闸门。所以 codex 的插件增删启停之后必须额外
做三件事（重生成配置、让 daemon 重读、写回 hook 信任），Claude 这三件都不需要 ——
它的启用状态写在可写的 ``settings.json``，插件目录每个会话重新解析。

这组用例钉两件事：
1. codex 的操作**确实**推了热生效；
2. Claude 的操作**完全没碰** codex daemon。第 2 条是回归重点：两条链在同一个
   ``plugin_*`` RPC 里，顺手写成一个分支、让 Claude 也去 stop/reload 一下，
   不会报错、也不会让任何测试变红，只会让每次装个 Claude 插件都打断一份无关的
   codex 会话。
"""

from __future__ import annotations

import sys
import tempfile
import zipfile
from io import BytesIO
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.config import Settings  # noqa: E402
from awb_common.store.types import AuthContext, Operator  # noqa: E402
from awb_node.rpc import RpcRouter  # noqa: E402


class _FakeCodexHost:
    """只回答「活没活着」和「被调用了什么」，不碰真 socket。"""

    def __init__(self, *, running: bool = True, applied: dict[str, Any] | None = None) -> None:
        self.running = running
        self.applied = applied if applied is not None else {"applied": True}
        self.calls: list[str] = []

    def daemon_running(self, _operator: Operator) -> bool:
        self.calls.append("daemon_running")
        return self.running

    def apply_plugin_config(self, _operator: Operator) -> dict[str, Any]:
        self.calls.append("apply_plugin_config")
        return self.applied

    def trust_plugin_hooks(self, _operator: Operator, **_kw) -> dict[str, str]:  # noqa: ANN003
        self.calls.append("trust_plugin_hooks")
        return {"pony@kwork-local:hooks/x.json:session_start:0:0": "sha256:abc"}


def _zip_with_manifest(folder: str, manifest_rel: str, name: str) -> bytes:
    buf = BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"{folder}/{manifest_rel}", '{"name": "%s", "description": "d"}' % name)
    return buf.getvalue()


def _make(op_root: Path, *, codex: _FakeCodexHost | None) -> tuple[RpcRouter, AuthContext]:
    router = RpcRouter(MagicMock(), settings=Settings(data_dir=op_root / "data"), codex=codex)
    ctx = AuthContext(
        kind="operator",
        operator=Operator(
            id="op-1",
            name="alice",
            display_name="Alice",
            personal_root=str(op_root / "alice"),
            created_at="2026-01-01T00:00:00Z",
            unix_uid=30003,
            unix_gid=30003,
            home_dir=str(op_root / "alice" / "home"),
        ),
    )
    (op_root / "alice" / "home").mkdir(parents=True, exist_ok=True)
    return router, ctx


def _install(router: RpcRouter, ctx: AuthContext, *, agent: str, name: str) -> dict[str, Any]:
    manifest = ".codex-plugin/plugin.json" if agent == "codex" else ".claude-plugin/plugin.json"
    return router.plugin_install_package(
        ctx,
        {"agent": agent, "archive_base64": _zip_with_manifest(name, manifest, name)},
    )


@pytest.fixture()
def _posix_mode(monkeypatch):
    """Windows 上没有 chown，0o440 也只被翻译成只读属性；生产里跑这个的是 root，
    本来就不受 mode 位约束，测试中性化掉才验得到逻辑本身。"""
    import os

    monkeypatch.setattr(os, "chown", lambda *a, **k: None, raising=False)
    monkeypatch.setattr(os, "chmod", lambda *a, **k: None, raising=False)


def test_codex_install_applies_plugin_config_live(_posix_mode) -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        codex = _FakeCodexHost()
        router, ctx = _make(root, codex=codex)
        result = _install(router, ctx, agent="codex", name="pony")
        assert "trust_plugin_hooks" in codex.calls
        assert "apply_plugin_config" in codex.calls
        assert result["live"]["applied"] is True
        assert result["live"]["trustedHooks"] == 1


def test_codex_hook_trust_is_persisted_before_second_apply(_posix_mode) -> None:
    """顺序:先让 codex 看见插件、读出各 hook 的 hash,带着信任再写一遍。
    ``currentHash`` 在 codex 真的加载了插件之后才存在,少跑第一趟新装的插件 hook
    永远拿不到 hash。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        codex = _FakeCodexHost()
        router, ctx = _make(root, codex=codex)
        _install(router, ctx, agent="codex", name="pony")

        assert codex.calls == [
            "daemon_running",
            "apply_plugin_config",
            "trust_plugin_hooks",
            "apply_plugin_config",
        ]
        from awb_node.workspace import fs as fsmod

        assert ctx.operator.home_dir
        trust = fsmod.read_codex_hook_trust(Path(ctx.operator.home_dir))
        assert trust == {"pony@kwork-local:hooks/x.json:session_start:0:0": "sha256:abc"}


def test_codex_change_skips_when_no_daemon(_posix_mode) -> None:
    """daemon 没在跑就不推:没有读者,下次 spawn 按同一份落库状态重生成 config.toml,
    等价生效。硬推反而要为了一个没人读的文件去起 proxy。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        codex = _FakeCodexHost(running=False)
        router, ctx = _make(root, codex=codex)
        result = _install(router, ctx, agent="codex", name="pony")
        assert codex.calls == ["daemon_running"]
        assert result["live"] == {"applied": False, "reason": "daemon_not_running"}


@pytest.mark.parametrize("op", ["install", "set_enabled", "uninstall"])
def test_claude_plugin_ops_never_touch_the_codex_daemon(_posix_mode, op: str) -> None:
    """**回归重点。** Claude 的插件链路不该碰 codex daemon 一根手指头。

    两条链共用一个 ``plugin_*`` RPC，顺手把热生效写成"两个引擎都做"不会报错、也不会
    让任何测试变红，只会让每次装个 Claude 插件都去重写、重载一份无关的 codex 配置，
    严重时打断别人正在跑的 codex 会话。
    """
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        codex = _FakeCodexHost()
        router, ctx = _make(root, codex=codex)

        if op == "install":
            _install(router, ctx, agent="claude-code", name="plug")
        else:
            _install(router, ctx, agent="claude-code", name="plug")
            codex.calls.clear()
            if op == "set_enabled":
                router.plugin_set_enabled(ctx, {"agent": "claude-code", "name": "plug", "enabled": False})
            else:
                router.plugin_uninstall(ctx, {"agent": "claude-code", "name": "plug"})

        assert codex.calls == [], f"claude {op} must not touch the codex daemon, saw {codex.calls}"


def test_claude_install_result_shape_is_unchanged(_posix_mode) -> None:
    """Claude 的返回值不该多出 ``live``：桌面按这个对象渲染，凭空多一个字段没有意义，
    也会让"两个引擎同形"这条判据失去参照。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        router, ctx = _make(root, codex=_FakeCodexHost())
        assert "live" not in _install(router, ctx, agent="claude-code", name="plug")


def test_codex_change_tolerates_missing_codex_host(_posix_mode) -> None:
    """没接 codex host 的部署（二进制缺席等）不该因为插件操作直接报错 —— 落库成功
    就是成功。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        router, ctx = _make(root, codex=None)
        result = _install(router, ctx, agent="codex", name="pony")
        assert "live" not in result
        assert result["installed"] is True


def test_codex_uninstall_prunes_hook_trust_when_no_daemon(_posix_mode) -> None:
    """插件卸了,它在 ``[hooks.state.*]`` 里的信任记录也要跟着走。

    这条专测 **daemon 没在跑** 的路径,因为那才是这个剪枝真正扛事的地方:有活
    daemon 时,下一步的 reload 会让 codex 不再报这个插件的 hook,重新落盘的信任
    自然就只剩别的插件了;而没有 daemon 时没人重算,不剪就在 config.toml 里留一份
    指向不存在 hook 的 ``[hooks.state.*]``。
    """
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        router, ctx = _make(root, codex=_FakeCodexHost(running=False))
        home = Path(ctx.operator.home_dir)

        from awb_node.workspace import fs as fsmod

        _install(router, ctx, agent="codex", name="pony")
        # 装的时候没有 daemon 可问,信任得手工种一份,模拟"以前跑过、落过信任"。
        fsmod.write_codex_hook_trust(
            home,
            {
                "pony@kwork-local:hooks/x.json:session_start:0:0": "sha256:abc",
                "other@kwork-local:hooks/y.json:session_start:0:0": "sha256:def",
            },
            owner_uid=None,
            owner_gid=None,
        )

        router.plugin_uninstall(ctx, {"agent": "codex", "name": "pony"})
        assert fsmod.read_codex_hook_trust(home) == {
            "other@kwork-local:hooks/y.json:session_start:0:0": "sha256:def"
        }
