#!/usr/bin/env python3
"""Admin Web 调用的每个 RPC 方法，控制面都必须注册。

失败方式只在浏览器里可见：点一个按钮，后端回 unknown method，界面上是一条红字。
跑测试、跑 smoke 都发现不了，所以这里直接对两侧源码取交集。

顺带钉住 Codex 那条链路：CP 早就注册了 admin_global_codex_model_catalog_refresh，
前端一直不渲染 Codex 目录，运维对 Codex 是纯黑盒。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

_FRONTEND_SRC = _SERVER / "control-plane" / "frontend" / "src"
_CP_APP = _SERVER / "control-plane" / "awb_cp" / "app.py"

#: 前端 api.ts 里的 `rpc<T>(token, "method"...)`。
_FRONTEND_RPC = re.compile(r'\brpc<[^>]*>\(\s*token\s*,\s*"([a-z0-9_]+)"')
#: CP control_methods 表里的 `"method": handler`。
_CP_METHOD = re.compile(r'^\s{8}"(admin_[a-z0-9_]+)":', re.MULTILINE)


def _frontend_rpc_methods() -> set[str]:
    methods: set[str] = set()
    for path in sorted(_FRONTEND_SRC.rglob("*.ts")) + sorted(_FRONTEND_SRC.rglob("*.tsx")):
        methods |= set(_FRONTEND_RPC.findall(path.read_text(encoding="utf-8")))
    return methods


def _cp_registered_methods() -> set[str]:
    modules = (_CP_APP, _CP_APP.with_name("space_cleanup.py"))
    return {method for module in modules for method in _CP_METHOD.findall(module.read_text(encoding="utf-8"))}


def test_every_admin_ui_rpc_is_registered() -> None:
    frontend = _frontend_rpc_methods()
    assert frontend, "没从 admin 前端源码里解析出任何 RPC 调用，正则该修了"
    registered = _cp_registered_methods()
    assert registered, "没从 app.py 里解析出 control_methods 表，正则该修了"
    missing = sorted(m for m in frontend if m.startswith("admin_") and m not in registered)
    assert not missing, f"admin 前端调用了控制面没注册的方法: {missing}"


def test_admin_ui_surfaces_the_codex_model_catalog() -> None:
    frontend = _frontend_rpc_methods()
    assert "admin_global_codex_model_catalog_refresh" in frontend, (
        "Codex 目录刷新在 CP 早已注册，管理端必须有入口，否则运维对 Codex 是纯黑盒"
    )
    settings_page = (_FRONTEND_SRC / "pages" / "SettingsPage.tsx").read_text(encoding="utf-8")
    # 目录数据本身也要渲染出来，只有一个刷新按钮等于看不见结果。
    assert "codex_catalog_meta" in settings_page
    assert "codex_catalog" in settings_page


if __name__ == "__main__":
    test_every_admin_ui_rpc_is_registered()
    test_admin_ui_surfaces_the_codex_model_catalog()
    print("ok")
