"""管理端：C-01 ~ C-15、C-23、C-24、C-31，以及模型目录 M-01。

只经 CP 的对外 `/rpc`（管理员 token）与几个专用 HTTP 路由驱动，不 import 产品代码。
"""

from __future__ import annotations

import io
import json
import re
import shutil
import subprocess
import time
import urllib.parse
import uuid
import zipfile

import pytest

from bridge import ClaudeBridge
from lab import CP_URL, ADMIN_TOKEN, Cp, Node, acc_name, declare_oversize, http


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------


def _header(resp, name: str) -> str:
    lowered = name.lower()
    for key, value in resp.headers.items():
        if key.lower() == lowered:
            return value
    return ""


def _online_node_ids(cp: Cp) -> set:
    return {n["id"] for n in cp.must("admin_node_list")["nodes"] if n.get("status") == "online"}


def _wait_settings_applied(cp: Cp, timeout: float = 60.0) -> dict:
    """等设置真的下发生效——但只等在线节点。

    ``sync.all_applied`` 要求**全部**节点行都 applied，包括其它用例（如 C-01）
    留下的、永远拿不到心跳的占位节点；等那种节点只会一路等到超时。改成只看
    当前在线的 node_a/node_b 是否都 applied 到目标 revision。
    """
    deadline = time.time() + timeout
    settings = cp.must("admin_platform_settings_get")
    while time.time() < deadline:
        online = _online_node_ids(cp)
        rows = {row["node_id"]: row for row in (settings.get("sync") or {}).get("nodes") or []}
        target_revision = settings.get("revision")
        if online and all(
            rows.get(nid, {}).get("status") == "applied" and rows.get(nid, {}).get("applied_revision") == target_revision
            for nid in online
        ):
            return settings
        time.sleep(1.5)
        settings = cp.must("admin_platform_settings_get")
    return settings


NOTICE = {
    "zh-CN": {"topics": [{"title": "acc 验收占位", "category": "improvement"}]},
    "en": {"topics": [{"title": "acc placeholder", "category": "improvement"}]},
}


# ---------------------------------------------------------------------------
# C-01 节点注册
# ---------------------------------------------------------------------------


def _register_node(node_id: str, credential: str, *, name: str, public_url: str) -> "object":
    return http(
        "POST",
        f"{CP_URL}/node/register",
        json_body={"node_id": node_id, "name": name, "public_url": public_url},
        token=credential,
    )


@pytest.mark.case("C-01")
def test_unmanaged_node_registration_is_refused(cp: Cp) -> None:
    before = cp.must("admin_node_list")["nodes"]
    for node_id in (acc_name("unmanaged-node"), before[0]["id"]):
        response = _register_node(node_id, acc_name("wrong-credential"), name=acc_name("node"), public_url="https://unmanaged.example")
        assert response.status == 401, response.body
    assert {n["id"]: n["public_url"] for n in cp.must("admin_node_list")["nodes"]} == {n["id"]: n["public_url"] for n in before}
    for method in ("admin_node_create", "admin_node_registration_approve", "admin_node_registration_refuse"):
        response = cp.admin(method, {})
        assert response.status == 404 and response.code == "unknown_method", response.body


# ---------------------------------------------------------------------------
# C-02 SSH 上传开关
# ---------------------------------------------------------------------------


def _wait_for_ssh_gate(me: Node, host: str, *, disabled: bool, timeout: float = 40.0) -> None:
    """节点侧 ``ssh_upload_enabled()`` 是直读 DB、带 30s 本地缓存的 —— 与
    ``admin_platform_settings_get`` 的 ``sync.nodes[*].applied`` 是两套完全不
    相关的机制（后者只管走心跳下发的 runtime.config，这个开关走的是节点自己
    另一条按 key 缓存的 DB 读路径），等 ``sync.all_applied`` / 在线节点 applied
    对这个开关不是正确信号，会在缓存没过期时提前判定成功。直接反复探测真实
    行为，等它翻转到位。
    """
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        r = me.rpc("ssh_fs_mkdir", {"host": host, "path": "/tmp/acc-x"})
        last = r
        currently_disabled = (not r.ok) and r.code == "ssh_upload_disabled"
        if currently_disabled == disabled:
            return
        time.sleep(1.5)
    raise AssertionError(f"SSH 上传开关 40s 内没能翻到 disabled={disabled}: {last.body if last else None}")


@pytest.mark.case("C-02")
def test_ssh_upload_switch_gates_mutations(cp: Cp, me: Node) -> None:
    original = bool((cp.must("admin_platform_settings_get").get("upload") or {}).get("ssh_enabled"))
    fake_host = acc_name("gatehost")
    try:
        cp.must("admin_platform_settings_set", {"upload_ssh_enabled": False})
        _wait_for_ssh_gate(me, fake_host, disabled=True)
        r = me.rpc("ssh_fs_mkdir", {"host": fake_host, "path": "/tmp/acc-x"})
        assert not r.ok and r.code == "ssh_upload_disabled", r.body

        cp.must("admin_platform_settings_set", {"upload_ssh_enabled": True})
        _wait_for_ssh_gate(me, fake_host, disabled=False)
        r2 = me.rpc("ssh_fs_mkdir", {"host": fake_host, "path": "/tmp/acc-x"})
        assert not r2.ok and r2.code != "ssh_upload_disabled", r2.body
    finally:
        cp.admin("admin_platform_settings_set", {"upload_ssh_enabled": original})
        _wait_for_ssh_gate(me, fake_host, disabled=not original)


# ---------------------------------------------------------------------------
# C-03 用量/额度跨节点汇总，一个节点离线时其余照常（需要 docker 控节点容器）
# ---------------------------------------------------------------------------


@pytest.mark.case("C-03")
@pytest.mark.weekly
def test_usage_overview_survives_node_offline(cp: Cp) -> None:
    if shutil.which("docker") is None:
        pytest.skip("需要 docker 控制节点容器，只在测试机上跑")
    container = "kwork-node-b"
    subprocess.run(["docker", "stop", container], check=True, capture_output=True, timeout=60)
    try:
        # 节点离线判定按 node_offline_after_sec（默认 60s 未收到心跳）来，等够它。
        deadline = time.time() + 90
        offline = False
        while time.time() < deadline:
            nodes = cp.must("admin_node_list")["nodes"]
            row = next((n for n in nodes if n["id"] == "node_b"), None)
            if row and row.get("status") != "online":
                offline = True
                break
            time.sleep(3)
        assert offline, "node_b 没有在限定时间内被标记离线"

        usage = cp.must("admin_usage_overview", {"days": 1})
        per_node = {row["node_id"]: row for row in usage.get("per_node") or []}
        assert "node_b" in per_node and per_node["node_b"].get("error"), usage
        # 只看 node_a：其它 id 里可能混着别的用例留下的 disabled 占位节点
        # （产品没有 delete node 的 RPC），那些天然会失败，不代表这条用例的判据。
        assert "node_a" in per_node and "error" not in per_node["node_a"], usage

        quota = cp.must("admin_token_quota_list")
        assert isinstance(quota, dict)
    finally:
        subprocess.run(["docker", "start", container], check=True, capture_output=True, timeout=60)
        deadline = time.time() + 60
        while time.time() < deadline:
            nodes = cp.must("admin_node_list")["nodes"]
            row = next((n for n in nodes if n["id"] == "node_b"), None)
            if row and row.get("status") == "online":
                break
            time.sleep(2)


# ---------------------------------------------------------------------------
# C-04 合规总览
# ---------------------------------------------------------------------------


@pytest.mark.case("C-04")
def test_compliance_overview_aggregates_by_operator(cp: Cp) -> None:
    r = cp.must("admin_compliance_overview", {"days": 7})
    assert isinstance(r.get("per_operator"), list)
    assert isinstance(r.get("hits"), list)
    assert isinstance(r.get("failures"), list)


# ---------------------------------------------------------------------------
# C-05 / C-06 客户端版本发布
# ---------------------------------------------------------------------------


@pytest.mark.case("C-06")
def test_client_release_asset_over_limit_rejected() -> None:
    version = f"999.0.0-acc.{uuid.uuid4().hex[:8]}"
    platform = "win32-x64"
    query = urllib.parse.urlencode({"version": version, "platform": platform})
    # 声明 500MiB + 1B（超过服务端硬编码上限），服务端不读 body 就回 413
    r = declare_oversize(
        f"{CP_URL}/admin/client-releases/assets?{query}",
        500 * 1024 * 1024 + 1,
        token=ADMIN_TOKEN,
        headers={"Content-Type": "application/octet-stream", "X-Filename": urllib.parse.quote("asset.zip")},
    )
    assert r.status == 413 and r.body.get("code") == "file_too_large", (r.status, r.body)


# ---------------------------------------------------------------------------
# C-07 日志导出
# ---------------------------------------------------------------------------


@pytest.mark.case("C-07")
def test_log_export_zip_shape_and_bad_params_404(cp: Cp) -> None:
    today = time.strftime("%Y-%m-%d")
    r = http(
        "GET",
        f"{CP_URL}/admin/logs/export?date={today}&scope=service",
        token=ADMIN_TOKEN,
    )
    assert r.status == 200, r.body
    assert _header(r, "Content-Type").startswith("application/zip")
    archive = zipfile.ZipFile(io.BytesIO(r.body if isinstance(r.body, bytes) else b""))
    names = archive.namelist()
    assert all("/" not in n or n.split("/", 1)[0] == "control-plane" for n in names), names

    bad = http(
        "GET",
        f"{CP_URL}/admin/logs/file?date={today}&rel=nope.log&node_id=acc-not-a-node",
        token=ADMIN_TOKEN,
    )
    assert bad.status == 404, bad.body


# ---------------------------------------------------------------------------
# C-20 日志清单：每个账号的 daemon 日志都在，日期按北京时间
# ---------------------------------------------------------------------------


def _beijing_today() -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(time.time() + 8 * 3600))


def _raw(resp) -> bytes:
    assert resp.status == 200, f"{resp.status} {resp.body!r:.300}"
    return resp.body if isinstance(resp.body, bytes) else json.dumps(resp.body).encode()


@pytest.mark.case("C-20")
def test_log_list_keeps_every_account_daemon_log(cp: Cp, tmp_account) -> None:
    accts = [tmp_account("node_a"), tmp_account("node_a")]
    for acct in accts:
        node = acct.login()
        # 连上 /cc-mgr 就会拉起这个账号的 cc-mgr，它启动时往自己的日志写一行带账号目录的 ready。
        bridge = ClaudeBridge(node.url, node.token)
        try:
            bridge.hello()
        finally:
            bridge.close()

    today = _beijing_today()
    names = {a.username: f"{a.username}-ccmgr-{today}.log" for a in accts}
    deadline = time.time() + 60
    while True:
        rows = cp.must("admin_log_day_list", {"date": today, "scope": ""})["files"]
        found = {u: next((r for r in rows if r["name"] == n), None) for u, n in names.items()}
        if all(found.values()) or time.time() > deadline:
            break
        time.sleep(3)
    assert all(found.values()), f"「全部归属」里缺账号的 cc-mgr 日志：{[u for u, r in found.items() if not r]}"

    for username, row in found.items():
        other = next(u for u in names if u != username)
        query = f"date={today}&rel={row['rel']}&node_id={row['node_id']}&scope="
        body = _raw(http("GET", f"{CP_URL}/admin/logs/file?{query}", token=ADMIN_TOKEN, timeout=120))
        assert f"/operators/{username}/".encode() in body, f"{row['name']} 下载内容不是 {username} 的"
        assert f"/operators/{other}/".encode() not in body, f"{row['name']} 里混进了 {other} 的内容"

    archive = zipfile.ZipFile(
        io.BytesIO(_raw(http("GET", f"{CP_URL}/admin/logs/export?date={today}&scope=", token=ADMIN_TOKEN, timeout=300)))
    )
    for username, name in names.items():
        entry = next((n for n in archive.namelist() if n.endswith(f"/{username}/{name}")), None)
        assert entry, f"「下载这一天」的 zip 里没有 {name}"
        assert f"/operators/{username}/".encode() in archive.read(entry)

    # 故意打一个 404：失败请求一定进控制面日志，保证今天的文件里有新写的行。
    http("GET", f"{CP_URL}/admin/logs/file?date={today}&rel=nope.log&node_id=acc-not-a-node", token=ADMIN_TOKEN)
    rows = cp.must("admin_log_day_list", {"date": today, "scope": "service"})["files"]
    cp_row = next((r for r in rows if r["name"] == f"control-plane-{today}.log"), None)
    assert cp_row, f"没有控制面今天（北京时间 {today}）的日志：{[r['name'] for r in rows]}"
    query = f"date={today}&rel={cp_row['rel']}&node_id=control-plane&scope=service"
    text = _raw(http("GET", f"{CP_URL}/admin/logs/file?{query}", token=ADMIN_TOKEN, timeout=120)).decode("utf-8", "replace")
    stamps = re.findall(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\S*) ", text, re.M)
    assert stamps and stamps[-1].endswith("+08:00"), f"控制面最新一行的时间不是北京时间：{stamps[-1:]}"
    assert stamps[-1].startswith(today), f"最新一行 {stamps[-1]} 不在北京时间 {today} 这一天"


# ---------------------------------------------------------------------------
# C-08 GitLab 令牌
# ---------------------------------------------------------------------------


@pytest.mark.case("C-08")
def test_gitlab_token_configured_flag_never_echoes_raw(cp: Cp) -> None:
    """不覆盖真实 lab 现有的 GitLab token（其它用例的 git 功能依赖它），只对
    当前状态断言：设置读取接口显示"已配置"，且返回体里除一个短哈希指纹外，
    没有任何看起来像原文token 的字段。

    对"设置后显示已配置"这半句：`admin_platform_settings_set` 只接受整串替换
    （没有"追加/校验旧值"的半条路），黑盒下没有别的方式能在不破坏现值的前提下
    验证这半句，所以这里只覆盖读取路径。
    """
    settings = cp.must("admin_platform_settings_get")
    gitlab = settings.get("gitlab") or {}
    assert isinstance(gitlab.get("token_configured"), bool)

    if gitlab.get("token_configured"):
        fingerprint = gitlab.get("fingerprint") or gitlab.get("token_fingerprint")
        assert fingerprint and re.fullmatch(r"[0-9a-f]{12}", fingerprint), fingerprint
        # 指纹是 sha256 截断成 12 位 hex；真实 GitLab token（glpat-/PAT 一般 20+ 字
        # 符、含大小写混合或下划线）不会长这个形状，形状本身就是"没有回显原文"的
        # 证据。额外扫一遍整份返回体，找不出任何字段值形似真正的 token。
        raw = json.dumps(settings)
        assert not re.search(r"glpat-[0-9A-Za-z_-]{10,}", raw), "返回体里出现了形似 GitLab token 的明文"

    # 关键字段本身不应该是长明文：configured/fingerprint 之外没有第三个字段能装原文。
    assert set(gitlab) <= {
        "base_url", "project_path", "token_configured", "token_fingerprint", "configured", "fingerprint",
    }, gitlab


# ---------------------------------------------------------------------------
# C-09 引擎更新（会真的对在线节点触发引擎升级/回滚；每周档在周日晚上跑，没人用 lab，用户已拍板
# 接受这条代价）
# ---------------------------------------------------------------------------


@pytest.mark.case("C-09")
@pytest.mark.weekly
@pytest.mark.slow(900)  # 真的下载引擎包
def test_engine_update_rollback_blocked_while_in_progress(cp: Cp) -> None:
    engine = "codex"
    checked = cp.must("admin_engine_update_check")
    target_version = checked["versions"][engine]
    before_status = cp.must("admin_engine_update_status")
    original_target = (before_status.get("targets") or {}).get(engine)
    online = _online_node_ids(cp)
    assert online, "没有在线节点，验证不了引擎更新"

    cp.must("admin_engine_update_start", {"engine": engine, "version": target_version})
    try:
        # 刚起步应该能看到某台在线节点处于未完成状态，此时回滚必须被拒。
        deadline = time.time() + 20
        in_progress = False
        while time.time() < deadline:
            status = cp.must("admin_engine_update_status")
            nodes = status.get("nodes") or {}
            in_progress = any(
                str((nodes.get(nid, {}).get(engine) or {}).get("state") or "")
                in {"pending", "downloading", "takeover"}
                for nid in online
            )
            if in_progress:
                break
            time.sleep(1)
        assert in_progress, "更新刚起步应该能看到未完成状态"
        rollback = cp.admin("admin_engine_update_rollback", {"engine": engine})
        assert not rollback.ok, rollback.body

        # 等它真的跑完，在线节点都 applied 到新版本。
        deadline = time.time() + 300
        applied = False
        while time.time() < deadline:
            status = cp.must("admin_engine_update_status")
            nodes = status.get("nodes") or {}
            applied = all((nodes.get(nid, {}).get(engine) or {}).get("state") == "applied" for nid in online)
            if applied:
                break
            time.sleep(5)
        assert applied, f"{engine} 引擎更新没有在限定时间内收敛"
    finally:
        # 只有全部收敛（没有节点在 pending/downloading/takeover）才允许回滚；
        # 用回滚把版本放回原样，而不是自己再 start 一次新版本号。
        deadline = time.time() + 300
        while time.time() < deadline:
            status = cp.must("admin_engine_update_status")
            nodes = status.get("nodes") or {}
            if all(
                str((nodes.get(nid, {}).get(engine) or {}).get("state") or "") not in {"pending", "downloading", "takeover"}
                for nid in online
            ):
                break
            time.sleep(5)
        if original_target:
            cp.admin("admin_engine_update_rollback", {"engine": engine})


@pytest.mark.case("C-24")
@pytest.mark.weekly
@pytest.mark.slow(900)  # 目标节点没在最新版时会真的下载引擎包
def test_engine_update_can_target_one_engine_on_one_node(cp: Cp) -> None:
    online = sorted(_online_node_ids(cp))
    if len(online) < 2:
        pytest.skip("lab 在线节点不足两个，验证不了只升一个节点")
    chosen, other = online[0], online[1]
    started = cp.must("admin_engine_update_start", {"engines": ["codex"], "node_ids": [chosen]})
    assert list(started["targets"]) == ["codex"]
    assert list(started["nodes"][chosen]) == ["codex"]
    assert started["nodes"][other] == {}, "范围外的节点不该出现待更新"
    assert not cp.admin("admin_engine_update_start", {"engines": ["codex"], "node_ids": [chosen]}).ok, "上一轮没完成，不能再发起"

    deadline = time.time() + 600
    state = ""
    while time.time() < deadline:
        state = str(((cp.must("admin_engine_update_status")["nodes"].get(chosen) or {}).get("codex") or {}).get("state") or "")
        if state == "applied":
            break
        time.sleep(5)
    assert state == "applied", f"codex 更新没有在限定时间内收敛：{state}"
    assert (cp.must("admin_engine_update_status")["nodes"].get(other) or {}) == {}


# ---------------------------------------------------------------------------
# C-10 切换 Codex 认证方式（会重启节点上 codex 的全部 daemon，白天跑会打断用户
# 在 lab 上的真实会话——档位调整由协调者另找用户确认，这里只写不对真实 lab 执行）
# ---------------------------------------------------------------------------


@pytest.mark.case("C-10")
@pytest.mark.weekly
def test_codex_auth_mode_switch_marks_catalog_stale(cp: Cp) -> None:
    before = cp.must("admin_platform_settings_get")
    current_mode = ((before.get("auth") or {}).get("engines") or {}).get("codex") or "gateway"
    other_mode = "claude_subscription" if current_mode == "gateway" else "gateway"
    try:
        after = cp.must("admin_platform_settings_set", {"codex_auth_mode": other_mode})
        assert after["codex_catalog_meta"]["stale"] or after["codex_catalog_meta"]["loading"]
    finally:
        cp.admin("admin_platform_settings_set", {"codex_auth_mode": current_mode})
        _wait_settings_applied(cp)


# ---------------------------------------------------------------------------
# C-11 刷新模型目录
# ---------------------------------------------------------------------------


@pytest.mark.case("C-11")
@pytest.mark.weekly
def test_codex_model_catalog_refresh_returns_then_converges(cp: Cp) -> None:
    r = cp.must("admin_global_codex_model_catalog_refresh", {})
    assert "codex_catalog_meta" in r
    deadline = time.time() + 60
    meta = r["codex_catalog_meta"]
    while time.time() < deadline and meta.get("loading"):
        time.sleep(2)
        meta = cp.must("admin_platform_settings_get")["codex_catalog_meta"]
    assert not meta.get("loading"), f"60s 内没收敛: {meta}"


# ---------------------------------------------------------------------------
# C-12 / C-13 账号归属节点
# ---------------------------------------------------------------------------


@pytest.mark.case("C-13")
def test_operator_assign_to_node_b_is_recognized(cp: Cp, tmp_account) -> None:
    acct = tmp_account("node_a")
    cp.must("admin_operator_assign", {"name": acct.username, "home_node_id": "node_b"})
    node = acct.login()
    assert node.login["node"]["id"] == "node_b"
    who = node.must("whoami")
    assert who["display_name"] == acct.username


@pytest.mark.case("C-12")
@pytest.mark.weekly
def test_operator_migrate_moves_data_and_cleans_source(cp: Cp, tmp_account) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    node.must("fs_write", {"workspace": ws, "path": "keep.txt", "content": "acc-migrate-payload"})

    plan = cp.must("admin_operator_migration_plan", {"name": acct.username, "home_node_id": "node_b"})
    if plan.get("blockers"):
        pytest.skip(f"迁移前置条件不满足，环境限制：{plan['blockers']}")

    started = cp.must("admin_operator_migrate", {"name": acct.username, "home_node_id": "node_b"})
    migration_id = started["migration"]["id"]

    deadline = time.time() + 120
    state = None
    while time.time() < deadline:
        status = cp.must("admin_operator_migration_status", {"migration_id": migration_id})
        state = status["migration"]["state"]
        if state in {"succeeded", "failed"}:
            break
        time.sleep(2)
    assert state == "succeeded", status

    moved = acct.login()
    assert moved.login["node"]["id"] == "node_b"
    content = moved.must("fs_read", {"workspace": ws, "path": "keep.txt"})
    assert "acc-migrate-payload" in (content.get("content") or content.get("text") or str(content))

    cp.must("admin_operator_migrate_cleanup_source", {"name": acct.username, "migration_id": migration_id})


# ---------------------------------------------------------------------------
# C-14 管理后台网页
# ---------------------------------------------------------------------------


@pytest.mark.case("C-14")
def test_admin_web_opens_and_path_traversal_404() -> None:
    r = http("GET", f"{CP_URL}/admin")
    assert r.status == 200

    traversal = http("GET", f"{CP_URL}/admin/../../../../etc/passwd")
    assert traversal.status in (404, 200)  # 200 时必须是 SPA 落回 index，不是真的读到 /etc/passwd
    if traversal.status == 200:
        assert "root:" not in str(traversal.body)

    encoded = http("GET", f"{CP_URL}/admin/%2e%2e%2f%2e%2e%2fetc%2fpasswd")
    assert encoded.status in (404, 200)
    if encoded.status == 200:
        assert "root:" not in str(encoded.body)


# ---------------------------------------------------------------------------
# M-01 两个引擎的模型列表
# ---------------------------------------------------------------------------


@pytest.mark.case("M-01")
def test_model_lists_for_both_engines_not_empty_and_not_mixed(me: Node) -> None:
    claude = me.must("agent_capabilities", {"agent": "claude-code"})
    codex = me.must("agent_capabilities", {"agent": "codex"})

    assert claude["agent"] == "claude-code"
    assert codex["agent"] == "codex"
    assert claude["availableModels"], "Claude 模型列表不应为空"
    assert codex["availableModels"], "Codex 模型列表不应为空"

    claude_perms = {p["id"] for p in claude["permissionModes"]}
    codex_perms = {p["id"] for p in codex["permissionModes"]}
    assert claude_perms, codex_perms
    assert claude_perms != codex_perms, "两个引擎的权限档不应完全混同"


# ---------------------------------------------------------------------------
# C-16 节点会话列表给出账号用户名
# ---------------------------------------------------------------------------


@pytest.mark.case("C-16")
def test_node_session_list_names_operator(cp: Cp, me: Node) -> None:
    node_id = me.login["node"]["id"]
    users = {op["id"]: op["username"] for op in cp.must("admin_operator_list")["operators"]}
    rows = cp.must("admin_node_session_list", {"node_id": node_id, "limit": 50})["sessions"]
    assert rows, "节点上应该有 marcus 跑过的真实会话"
    named = [row for row in rows if row["operator"] in users]
    assert any(users[row["operator"]] == "marcus" for row in named), f"列表里应该有 marcus 的会话：{rows!r:.300}"
    for row in named:
        assert row.get("operator_name") == users[row["operator"]], row
