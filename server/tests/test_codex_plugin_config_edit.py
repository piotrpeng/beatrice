"""Codex 插件启用 / hook 信任的落点：``$CODEX_HOME/config.toml`` 本尊。

这组用例钉的是**外科式改写**这件事本身。为什么不能整份重新序列化：这张文件是
codex 自己也在写的（它会往里塞 ``[projects.*]`` trust、``[marketplaces.*]``、
自己的注释和格式），平台整份覆盖一次就把那些改动和格式全抹了；而且这是
operator 与 agent 共用的同一个文件，agent 自己跑 ``codex plugin add`` 写的也是它。
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.workspace import fs  # noqa: E402


def _home(tmp_path: Path) -> Path:
    home = tmp_path / "op" / "home"
    (home / ".xdt-server" / "v1" / "codex-home").mkdir(parents=True)
    return home


def _cfg(home: Path) -> Path:
    return fs._codex_config_toml_path(home)


def test_enable_writes_into_the_real_codex_home(tmp_path: Path) -> None:
    """落点必须是 ``$CODEX_HOME/config.toml``，不是 ``<home>/.codex/config.toml``。

    后者也存在于盘上（插件内容在那边），但 codex 进程读的是 $CODEX_HOME 那个。
    写错地方的表现是「插件页说启用了、codex 完全不知道」。
    """
    home = _home(tmp_path)
    fs.set_codex_plugin_enabled_in_config(home, "p@m", True, owner_uid=None, owner_gid=None)
    assert "[plugins." in _cfg(home).read_text(encoding="utf-8")


def test_enable_preserves_codex_own_content(tmp_path: Path) -> None:
    """codex 自己写的表与注释必须原样留下——整份重新生成就会把它们抹掉。"""
    home = _home(tmp_path)
    original = (
        "# codex 写的注释\n"
        'model = "gpt-5.5"\n'
        "\n"
        '[projects."/w"]\n'
        'trust_level = "trusted"\n'
    )
    _cfg(home).write_text(original, encoding="utf-8")
    fs.set_codex_plugin_enabled_in_config(home, "p@m", True, owner_uid=None, owner_gid=None)
    text = _cfg(home).read_text(encoding="utf-8")
    assert "# codex 写的注释" in text
    assert '[projects."/w"]' in text
    assert 'trust_level = "trusted"' in text
    assert '[plugins."p@m"]' in text
    assert "enabled = true" in text


def test_enable_toggles_existing_entry_in_place(tmp_path: Path) -> None:
    """同一个插件再启停一次应该是改那一行，不是又追加一段（追加会让 TOML 里出现
    重复表，codex 直接解析失败）。"""
    home = _home(tmp_path)
    for enabled in (True, False, True):
        fs.set_codex_plugin_enabled_in_config(home, "p@m", enabled, owner_uid=None, owner_gid=None)
    text = _cfg(home).read_text(encoding="utf-8")
    assert text.count('[plugins."p@m"]') == 1
    assert "enabled = true" in text
    assert "enabled = false" not in text


def test_hook_trust_upserts_without_dropping_foreign_entries(tmp_path: Path) -> None:
    """``[hooks.state.*]`` 里可能还有用户自己在界面上信过的 hook。那份信任不归平台
    管，整表替换就是替用户做决定。"""
    home = _home(tmp_path)
    _cfg(home).write_text(
        '[hooks.state."mine:hooks/x.json:stop:0:0"]\ntrusted_hash = "sha256:mine"\n',
        encoding="utf-8",
    )
    fs.write_codex_hook_trust(
        home, {"p@m:hooks/x.json:session_start:0:0": "sha256:abc"},
        owner_uid=None, owner_gid=None,
    )
    trust = fs.read_codex_hook_trust(home)
    assert trust == {
        "mine:hooks/x.json:stop:0:0": "sha256:mine",
        "p@m:hooks/x.json:session_start:0:0": "sha256:abc",
    }


def test_refuses_to_write_unparseable_toml(tmp_path: Path) -> None:
    """**写前必验。** config.toml 一坏 codex 整个起不来，所以宁可让这次 RPC 报错，
    也不能把一份读不动的配置留在盘上。"""
    home = _home(tmp_path)
    _cfg(home).write_text("this is not = = valid toml [[[\n", encoding="utf-8")
    with pytest.raises(fs.FsError) as ctx:
        fs.write_codex_config_toml(
            home, "still not = = valid [[[\n", owner_uid=None, owner_gid=None
        )
    assert ctx.value.code == "config_toml_invalid"
    # 原来那份（也是坏的）必须原样没被覆盖成新的坏内容。
    assert _cfg(home).read_text(encoding="utf-8") == "this is not = = valid toml [[[\n"


def test_corrupt_existing_config_does_not_get_silently_replaced(tmp_path: Path) -> None:
    """盘上已经坏了的时候，启用条目应当报错而不是「修好它」——静默丢弃 codex 的内容
    比报错危险得多。"""
    home = _home(tmp_path)
    _cfg(home).write_text("garbage = = [[[\n", encoding="utf-8")
    with pytest.raises(fs.FsError):
        fs.set_codex_plugin_enabled_in_config(home, "p@m", True, owner_uid=None, owner_gid=None)


def test_uninstall_removes_entry_and_its_hook_trust_only(tmp_path: Path) -> None:
    """卸插件要连带清掉它名下的 hook 信任（key 以 ``<plugin_id>:`` 开头），
    但不能碰别的插件的。"""
    home = _home(tmp_path)
    fs.set_codex_plugin_enabled_in_config(home, "gone@m", True, owner_uid=None, owner_gid=None)
    fs.set_codex_plugin_enabled_in_config(home, "stay@m", True, owner_uid=None, owner_gid=None)
    fs.write_codex_hook_trust(
        home,
        {
            "gone@m:hooks/x.json:session_start:0:0": "sha256:gone",
            "stay@m:hooks/x.json:session_start:0:0": "sha256:stay",
        },
        owner_uid=None, owner_gid=None,
    )
    fs.remove_codex_plugin_from_config(home, "gone@m", owner_uid=None, owner_gid=None)
    assert fs._config_plugins_map(_cfg(home).read_text(encoding="utf-8")) == {"stay@m": True}
    assert fs.read_codex_hook_trust(home) == {"stay@m:hooks/x.json:session_start:0:0": "sha256:stay"}


def test_plugin_id_with_quotes_is_rejected_not_injected(tmp_path: Path) -> None:
    """插件 id 会被拼进 TOML 键。带引号的 id 若能落盘就能把结构拆了——必须拒绝，
    而不是转义后照写。"""
    home = _home(tmp_path)
    with pytest.raises(fs.FsError):
        fs.write_codex_hook_trust(
            home, {'evil"]\ninjected = true': "sha256:x"}, owner_uid=None, owner_gid=None
        )


def test_agent_installed_plugin_shows_up_in_listing(tmp_path: Path) -> None:
    """列表读的是 config.toml，所以 agent 自己跑 ``codex plugin add`` 装的插件
    （平台没参与）也应当出现在插件页里。"""
    home = _home(tmp_path)
    cache = home / ".codex" / "plugins" / "cache" / "mkt" / "byagent" / "1.0.0"
    (cache / ".codex-plugin").mkdir(parents=True)
    (cache / ".codex-plugin" / "plugin.json").write_text(
        '{"name": "byagent", "version": "1.0.0"}', encoding="utf-8"
    )
    # 模拟 agent 自己跑 codex CLI 写下的条目。
    _cfg(home).write_text('[plugins."byagent@mkt"]\nenabled = true\n', encoding="utf-8")

    listed = fs.list_codex_plugins(personal_root=tmp_path / "op", home_dir=home)
    assert [(p["name"], p["enabled"]) for p in listed["plugins"]] == [("byagent", True)]


def test_multiline_string_line_starting_with_bracket_is_not_a_table_header() -> None:
    """三引号多行字符串里以 `[` 开头的内容行，不该被当成下一个表头。"""
    text = (
        '[plugins."p@m"]\n'
        'note = """\n'
        "intro text\n"
        "[not a header]\n"
        "more text\n"
        '"""\n'
        "enabled = false\n"
    )
    lines = text.splitlines()
    span = fs._toml_table_span(lines, '[plugins."p@m"]')
    assert span == (0, len(lines))

    updated = fs._toml_set_in_table(text, '[plugins."p@m"]', "enabled", "true")
    assert "[not a header]" in updated  # 字符串内容原样保留
    assert 'enabled = true' in updated
    assert updated.count('[plugins."p@m"]') == 1  # 没有因为误判表尾而重复插入表头

    removed = fs._toml_remove_table(text, '[plugins."p@m"]')
    assert removed == ""  # 整张表（含跨行字符串）被删干净，不留半截
