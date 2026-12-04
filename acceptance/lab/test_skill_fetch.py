"""技能 / 插件「从 URL 导入」：K-10、K-11。

桌面的做法：控制面 ``POST /team/v1/skills/fetch-url`` 下载打包成 zip 交回，桌面再交给节点
``skill_install_package`` / ``plugin_install_package`` 装进个人目录。这里照这条路走一遍。
K-11 要控制面连 GitHub，放周档。
"""

from __future__ import annotations

import pytest

from lab import CP_URL, Node, acc_name, http

SKILL_URL = "https://github.com/anthropics/skills/tree/main/skills/brand-guidelines"
PLUGIN_URL = "https://github.com/anthropics/claude-plugins-official/tree/main/plugins/example-plugin"
PLUGIN_NAME = "example-plugin"


def fetch(me: Node | None, body: dict) -> object:
    return http("POST", f"{CP_URL}/team/v1/skills/fetch-url", json_body=body,
                token=me.token if me else None, timeout=120)


@pytest.mark.case("K-10")
def test_fetch_url_rejects_unsupported_sources(me: Node) -> None:
    r = fetch(me, {"url": "https://example.com/acc/SKILL.md"})
    assert (r.status, r.code) == (400, "team_skill_import_unsupported"), r.body
    r = fetch(me, {"url": "https://skills.sh/acc/kit/acc", "kind": "plugin", "agent": "claude-code"})
    assert (r.status, r.code) == (400, "team_skill_import_unsupported"), r.body
    r = fetch(None, {"url": SKILL_URL})
    assert r.status == 401, r.body


@pytest.mark.case("K-11")
@pytest.mark.weekly
def test_fetch_url_then_install_into_personal_home(me: Node) -> None:
    plugins = me.must("plugin_list", {"agent": "claude-code"}).get("plugins") or []
    assert not any(p.get("name") == PLUGIN_NAME for p in plugins), \
        f"marcus 已经装着 {PLUGIN_NAME}，用例会卸掉它；先手动确认再跑"

    skill = fetch(me, {"url": SKILL_URL})
    assert skill.ok, f"下载技能失败: {skill.status} {skill.body!r:.400}"
    name = acc_name("urlskill")
    installed = me.must("skill_install_package",
                        {"archive_base64": skill.result["archive_base64"], "name": name})
    try:
        for agent in ("claude-code", "codex"):
            rows = me.must("skill_list", {"agent": agent}).get("skills") or []
            assert any(f"/{name}/" in (s.get("path") or "") for s in rows), f"{agent} 的技能列表里没有 {name}"
        assert "brand" in (me.must("skill_read", {"path": installed["path"]}).get("content") or "").lower()
    finally:
        me.must("skill_uninstall", {"name": name})

    plugin = fetch(me, {"url": PLUGIN_URL, "kind": "plugin", "agent": "claude-code"})
    assert plugin.ok, f"下载插件失败: {plugin.status} {plugin.body!r:.400}"
    assert plugin.result["name"] == PLUGIN_NAME
    me.must("plugin_install_package", {"agent": "claude-code", "archive_base64": plugin.result["archive_base64"]})
    try:
        plugins = me.must("plugin_list", {"agent": "claude-code"}).get("plugins") or []
        assert any(p.get("name") == PLUGIN_NAME for p in plugins), plugins
    finally:
        me.must("plugin_uninstall", {"agent": "claude-code", "name": PLUGIN_NAME})
