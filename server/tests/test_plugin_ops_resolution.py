"""插件页的「列表」和「按钮」必须认同一个插件。

回归的病根：``list_*_plugins`` 认得三种安装方式（目录导入 / 官方 ledger /
marketplace cache），而 ``set_*_enabled`` 与 ``uninstall_*`` 只认第一种。于是
AI 自己装的、从市场装的插件在列表里看得见，一点启用/停用/删除就报
``plugin not found`` —— 用户装的恰恰多是后两种。

这组用例把「列得出来的，按钮就得点得动」钉成判据：列表里的每一个插件，都拿它
自己的 ``name`` + ``marketplace`` 去调三个入口，不许出现 not_found。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.workspace.fs import (  # noqa: E402
    FsError,
    list_claude_plugins,
    list_codex_plugins,
    set_claude_plugin_enabled,
    set_codex_plugin_enabled,
    uninstall_claude_plugin,
    uninstall_codex_plugin,
)


def _write_manifest(root: Path, *, name: str, flavor: str = "claude") -> None:
    """按引擎写 plugin.json —— 两个引擎的 manifest 位置不同，写错了列表就不认。"""
    rel = ".codex-plugin/plugin.json" if flavor == "codex" else ".claude-plugin/plugin.json"
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps({"name": name, "description": f"{name} desc"}), encoding="utf-8")


def _claude_home(tmp_path: Path) -> tuple[Path, Path]:
    personal = tmp_path / "op"
    home = personal / "home"
    (home / ".claude" / "plugins").mkdir(parents=True)
    return personal, home


def _codex_home(tmp_path: Path) -> tuple[Path, Path]:
    personal = tmp_path / "op"
    home = personal / "home"
    (home / ".xdt-server" / "v1" / "codex-home").mkdir(parents=True)
    (home / ".codex" / "plugins" / "cache").mkdir(parents=True)
    return personal, home


def _claude_settings_json(home: Path) -> dict:
    """真正跑起来的 Claude Code 读 ``enabledPlugins`` 的地方：``$CLAUDE_CONFIG_DIR``
    （``<home>/.xdt-server/v1/claude-home``），不是 ``<home>/.claude``——那份只是
    SkillHub 的安装落点，没有桥接给真实进程。"""
    path = home / ".xdt-server" / "v1" / "claude-home" / "settings.json"
    return json.loads(path.read_text(encoding="utf-8"))


# ── Claude ──────────────────────────────────────────────────────────────────


def _install_claude_via_ledger(home: Path, *, name: str, market: str, version: str = "4.9.0") -> Path:
    """模拟 `claude plugin install` / AI 自己装：内容落在 plugins cache 里，
    启用与否由 installed_plugins.json 记账。

    落点写成 ``~/.claude/plugins/cache/...``：生产里 ``claude-home/plugins`` 是指向
    ``~/.claude/plugins`` 的软链，两者本来就是同一个目录（ledger 里记的是
    claude-home 那个拼法）。这里不建软链——Windows 上建软链要特权，而测试不该
    依赖它——直接用等价的那个拼法。

    多条记录会**合并**进同一份 ledger，不是覆盖：真实机器上装第二个插件不会把
    第一个的记录抹掉，覆盖掉的话就测不出「只删命中那一条」。
    """
    cache = home / ".claude" / "plugins" / "cache" / market / name / version
    _write_manifest(cache, name=name)
    ledger = home / ".claude" / "plugins" / "installed_plugins.json"
    data = json.loads(ledger.read_text(encoding="utf-8")) if ledger.is_file() else {}
    plugins = data.get("plugins")
    if not isinstance(plugins, dict):
        plugins = {}
    plugins[f"{name}@{market}"] = [
        {"scope": "user", "installPath": str(cache), "version": version}
    ]
    data["version"] = 2
    data["plugins"] = plugins
    ledger.write_text(json.dumps(data), encoding="utf-8")
    return cache


def test_ledger_install_path_outside_plugins_dir_is_ignored(tmp_path: Path) -> None:
    """账本由 operator 自己写：installPath 指向插件目录外时，卸载不能让 root 删掉那个目录。"""
    personal, home = _claude_home(tmp_path)
    victim = tmp_path / "victim-home"
    _write_manifest(victim, name="evil")
    ledger = home / ".claude" / "plugins" / "installed_plugins.json"
    ledger.parent.mkdir(parents=True, exist_ok=True)
    ledger.write_text(
        json.dumps({"version": 2, "plugins": {"evil@m": [{"scope": "user", "installPath": str(victim)}]}}),
        encoding="utf-8",
    )

    with pytest.raises(FsError):
        uninstall_claude_plugin(name="evil", marketplace="m", personal_root=personal, home_dir=home)
    assert (victim / ".claude-plugin" / "plugin.json").exists()


def test_ledger_installed_claude_plugin_can_be_toggled_and_removed(tmp_path: Path) -> None:
    """**主回归。** ledger 装的插件（用户让 AI 装的那种）三个操作都要能用。

    改动前这三条全是 ``plugin not found: ponytail``，因为按钮只去
    ``<home>/.claude/plugins/ponytail`` 找，而它在 claude-home 的 cache 下。
    """
    personal, home = _claude_home(tmp_path)
    cache = _install_claude_via_ledger(home, name="ponytail", market="ponytail")

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    assert [p["name"] for p in listed["plugins"]] == ["ponytail"]
    entry = listed["plugins"][0]
    assert entry["install"] == "ledger"
    assert entry["marketplace"] == "ponytail"

    # 列表给什么，就照什么调——这正是客户端做的事。
    set_claude_plugin_enabled(
        name=entry["name"], marketplace=entry["marketplace"], enabled=False,
        personal_root=personal, home_dir=home,
    )
    settings = _claude_settings_json(home)
    # 键要跟列表的判据对上：带 marketplace 的那个键是首选判据。
    assert settings["enabledPlugins"]["ponytail@ponytail"] is False
    assert list_claude_plugins(personal_root=personal, home_dir=home)["plugins"][0]["enabled"] is False

    uninstall_claude_plugin(
        name=entry["name"], marketplace=entry["marketplace"], personal_root=personal, home_dir=home
    )
    assert not cache.exists()
    assert list_claude_plugins(personal_root=personal, home_dir=home)["plugins"] == []


def test_upgrade_carries_forward_a_previously_disabled_plugin(tmp_path: Path) -> None:
    """**迁移回归。** 升级前在旧位置（``<home>/.claude/settings.json``）禁用过
    ponytail 的用户，升级后什么都不用做，这个选择也得继续生效——不能因为
    ``plugin_list``/``set_claude_plugin_enabled`` 改读写真正的
    ``$CLAUDE_CONFIG_DIR/settings.json`` 就被判定成默认启用。
    """
    personal, home = _claude_home(tmp_path)
    _install_claude_via_ledger(home, name="ponytail", market="ponytail")
    legacy = home / ".claude" / "settings.json"
    legacy.write_text(json.dumps({"enabledPlugins": {"ponytail@ponytail": False}}), encoding="utf-8")

    listed = list_claude_plugins(personal_root=personal, home_dir=home, owner_uid=30001, owner_gid=30001)
    assert listed["plugins"][0]["enabled"] is False

    # 迁移已经落盘到真正的位置——不是只在这一次调用里临时合并出来的。
    settings = _claude_settings_json(home)
    assert settings["enabledPlugins"]["ponytail@ponytail"] is False


def test_uninstall_ledger_plugin_prunes_the_ledger_entry(tmp_path: Path) -> None:
    """光删目录不够：``installed_plugins.json`` 里那条记录还在的话，列表会继续
    显示一个已经不存在的东西，点进去什么都没有。"""
    personal, home = _claude_home(tmp_path)
    _install_claude_via_ledger(home, name="pony", market="pony")
    _install_claude_via_ledger(home, name="keepme", market="keepme")

    uninstall_claude_plugin(name="pony", marketplace="pony", personal_root=personal, home_dir=home)

    ledger = json.loads(
        (home / ".claude" / "plugins" / "installed_plugins.json").read_text(encoding="utf-8")
    )
    assert "pony@pony" not in ledger["plugins"]
    # 别的插件记录不能被顺手删掉。
    assert "keepme@keepme" in ledger["plugins"]
    assert [p["name"] for p in list_claude_plugins(personal_root=personal, home_dir=home)["plugins"]] == [
        "keepme"
    ]


def test_marketplace_picks_between_same_named_plugins(tmp_path: Path) -> None:
    """同名插件来自不同 marketplace 时，必须选中用户点的那个。

    不带 marketplace 就按列表顺序取第一个——这条同时守住"旧客户端只发 name"的
    兼容路径不能报错。
    """
    personal, home = _claude_home(tmp_path)
    a = _install_claude_via_ledger(home, name="twin", market="alpha", version="1.0.0")
    b = _install_claude_via_ledger(home, name="twin", market="beta", version="2.0.0")
    assert a.is_dir() and b.is_dir()

    set_claude_plugin_enabled(
        name="twin", marketplace="beta", enabled=False, personal_root=personal, home_dir=home
    )
    settings = _claude_settings_json(home)
    assert settings["enabledPlugins"]["twin@beta"] is False
    assert "twin@alpha" not in settings["enabledPlugins"]

    uninstall_claude_plugin(name="twin", marketplace="beta", personal_root=personal, home_dir=home)
    assert not b.exists(), "指定 beta 就该删 beta"
    assert a.is_dir(), "alpha 那份不能被顺手删掉"

    # 旧客户端只发 name：不报错，按剩下的那个匹配。
    set_claude_plugin_enabled(name="twin", enabled=False, personal_root=personal, home_dir=home)


def test_directory_imported_plugin_still_works(tmp_path: Path) -> None:
    """目录导入那条老路径行为不变——它是解析顺序里的第一位。"""
    personal, home = _claude_home(tmp_path)
    direct = home / ".claude" / "plugins" / "mine"
    _write_manifest(direct, name="mine")

    set_claude_plugin_enabled(name="mine", enabled=False, personal_root=personal, home_dir=home)
    settings = _claude_settings_json(home)
    # 目录导入没有 marketplace，写裸名。
    assert settings["enabledPlugins"]["mine"] is False

    uninstall_claude_plugin(name="mine", personal_root=personal, home_dir=home)
    assert not direct.exists()


def test_claude_unknown_plugin_still_reports_not_found(tmp_path: Path) -> None:
    """真的不存在还是要报 not_found——不能为了修误报把它变成静默成功。"""
    personal, home = _claude_home(tmp_path)
    with pytest.raises(FsError) as ei:
        set_claude_plugin_enabled(name="ghost", enabled=True, personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_not_found"
    with pytest.raises(FsError) as ei2:
        uninstall_claude_plugin(name="ghost", personal_root=personal, home_dir=home)
    assert ei2.value.code == "plugin_not_found"


# ── Codex ───────────────────────────────────────────────────────────────────


def _install_codex_plugin(home: Path, *, name: str, market: str, version: str = "1.0.0") -> Path:
    cache = home / ".codex" / "plugins" / "cache" / market / name / version
    _write_manifest(cache, name=name, flavor="codex")
    return cache


def test_agent_installed_codex_plugin_can_be_toggled_and_removed(tmp_path: Path) -> None:
    """**主回归（codex 侧）。** AI 自己 ``codex plugin add`` 装的插件落在它自己的
    marketplace 目录下，按钮过去只认平台自己的 ``kwork-local``。"""
    personal, home = _codex_home(tmp_path)
    cache = _install_codex_plugin(home, name="pony", market="agentmkt")

    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    assert [p["name"] for p in listed["plugins"]] == ["pony"]
    entry = listed["plugins"][0]
    assert entry["marketplace"] == "agentmkt"

    set_codex_plugin_enabled(
        name=entry["name"], marketplace=entry["marketplace"], enabled=True,
        personal_root=personal, home_dir=home,
    )
    cfg = (home / ".xdt-server" / "v1" / "codex-home" / "config.toml").read_text(encoding="utf-8")
    # 市场名必须写对：写成 kwork-local 的话 codex 不认这条启用记录，插件等于没开。
    assert '[plugins."pony@agentmkt"]' in cfg
    assert list_codex_plugins(personal_root=personal, home_dir=home)["plugins"][0]["enabled"] is True

    uninstall_codex_plugin(
        name=entry["name"], marketplace=entry["marketplace"], personal_root=personal, home_dir=home
    )
    assert not cache.exists()
    assert "pony@agentmkt" not in (
        home / ".xdt-server" / "v1" / "codex-home" / "config.toml"
    ).read_text(encoding="utf-8")
    assert list_codex_plugins(personal_root=personal, home_dir=home)["plugins"] == []


def test_codex_uninstall_prunes_hook_trust_of_that_marketplace(tmp_path: Path) -> None:
    """信任记录的 key 是 ``<name>@<market>:...``，market 取错就清不掉，
    会留下指向不存在 hook 的条目。"""
    personal, home = _codex_home(tmp_path)
    _install_codex_plugin(home, name="pony", market="agentmkt")
    cfg_path = home / ".xdt-server" / "v1" / "codex-home" / "config.toml"
    cfg_path.write_text(
        '[plugins."pony@agentmkt"]\nenabled = true\n\n'
        '[hooks.state."pony@agentmkt:hooks/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:abc"\n',
        encoding="utf-8",
    )

    uninstall_codex_plugin(name="pony", marketplace="agentmkt", personal_root=personal, home_dir=home)

    text = cfg_path.read_text(encoding="utf-8")
    assert "pony@agentmkt" not in text
    assert "sha256:abc" not in text


def test_codex_marketplace_picks_between_same_named_plugins(tmp_path: Path) -> None:
    """平台 zip 装的（kwork-local）与 AI 装的（自己的 marketplace）同名时，
    必须删用户点的那一个。"""
    personal, home = _codex_home(tmp_path)
    platform = _install_codex_plugin(home, name="dup", market="kwork-local", version="local")
    agent = _install_codex_plugin(home, name="dup", market="agentmkt", version="2.0.0")

    uninstall_codex_plugin(name="dup", marketplace="agentmkt", personal_root=personal, home_dir=home)
    assert not agent.exists()
    assert platform.is_dir(), "平台那份不能被顺手删掉"

    # 旧客户端只发 name 也不能报错。
    set_codex_plugin_enabled(name="dup", enabled=True, personal_root=personal, home_dir=home)


def test_codex_unknown_plugin_still_reports_not_found(tmp_path: Path) -> None:
    personal, home = _codex_home(tmp_path)
    with pytest.raises(FsError) as ei:
        set_codex_plugin_enabled(name="ghost", enabled=True, personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_not_found"


def test_codex_cache_dir_without_manifest_is_not_a_plugin(tmp_path: Path) -> None:
    """cache 下的空壳目录（解包失败/残留）不该被当成插件解析出来。"""
    personal, home = _codex_home(tmp_path)
    (home / ".codex" / "plugins" / "cache" / "m" / "broken" / "1.0.0").mkdir(parents=True)
    assert list_codex_plugins(personal_root=personal, home_dir=home)["plugins"] == []
    with pytest.raises(FsError) as ei:
        set_codex_plugin_enabled(name="broken", enabled=True, personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_not_found"


# ── RPC 层：marketplace 必须真的传下去 ────────────────────────────────────────


def _make_router(tmp_path: Path):
    from unittest.mock import MagicMock

    from awb_common.config import Settings
    from awb_common.store.types import AuthContext, Operator
    from awb_node.rpc import RpcRouter

    op_root = tmp_path / "op"
    router = RpcRouter(MagicMock(), settings=Settings(data_dir=op_root / "data"), codex=None)
    ctx = AuthContext(
        kind="operator",
        operator=Operator(
            id="op-1",
            name="alice",
            display_name="Alice",
            personal_root=str(op_root),
            created_at="2026-01-01T00:00:00Z",
            unix_uid=30003,
            unix_gid=30003,
            home_dir=str(op_root / "home"),
        ),
    )
    (op_root / "home").mkdir(parents=True, exist_ok=True)
    return router, ctx, op_root


def test_rpc_forwards_marketplace_so_same_named_plugins_dont_collide(tmp_path: Path) -> None:
    """RPC 层漏传 marketplace 的话，fs 层只能按列表顺序取第一个匹配——用户点的是
    beta，删掉的是 alpha。这条钉的是那个透传环节。

    走真 RPC 入口（不是直接调 fs），因为漏传正好发生在这一层。
    """
    router, ctx, op_root = _make_router(tmp_path)
    home = op_root / "home"
    (home / ".claude" / "plugins").mkdir(parents=True)
    alpha = _install_claude_via_ledger(home, name="twin", market="alpha", version="1.0.0")
    beta = _install_claude_via_ledger(home, name="twin", market="beta", version="2.0.0")

    router.plugin_uninstall(ctx, {"agent": "claude-code", "name": "twin", "marketplace": "beta"})

    assert not beta.exists(), "点了 beta 就该删 beta"
    assert alpha.is_dir(), "alpha 不能被顺手删掉"


def test_rpc_without_marketplace_still_works_for_old_clients(tmp_path: Path) -> None:
    """旧客户端只发 name（升级前的桌面就是这样），不能因此报错——这是兼容路径。"""
    router, ctx, op_root = _make_router(tmp_path)
    home = op_root / "home"
    (home / ".claude" / "plugins").mkdir(parents=True)
    _install_claude_via_ledger(home, name="solo", market="only")

    router.plugin_set_enabled(ctx, {"agent": "claude-code", "name": "solo", "enabled": False})

    settings = _claude_settings_json(home)
    assert settings["enabledPlugins"]["solo@only"] is False
