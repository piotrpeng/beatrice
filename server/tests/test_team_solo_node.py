"""Solo 会话的团队工具（节点侧）：team_solo_attach / detach 写的状态文件，和 awb-team-mcp.py --session 的读法。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common.store.types import AuthContext
from awb_node.rpc import RpcError, RpcRouter
from test_team_mcp_script import SCRIPT, FakeNode, TOKEN, call, payload


def make_router(tmp_path: Path, port: int = 8788) -> tuple[RpcRouter, AuthContext, Path]:
    root = tmp_path / "operators" / "brady"
    (root / "home").mkdir(parents=True)
    (root / "state").mkdir()
    operator = SimpleNamespace(id="brady", name="brady", personal_root=str(root), home_dir=str(root / "home"),
                               unix_user="awb_brady", unix_uid=None, unix_gid=None)
    router = RpcRouter(store=None, settings=SimpleNamespace(port=port))
    return router, AuthContext(kind="operator", operator=operator), root


def state_file(root: Path, session_id: str) -> Path:
    return root / "state" / "team" / "solo" / f"{session_id}.json"


def test_attach_writes_owner_only_file_with_loopback_url(tmp_path: Path) -> None:
    router, ctx, root = make_router(tmp_path, port=9911)
    assert router.team_solo_attach(ctx, {"session_id": "s1", "token": "tst_abc"}) == {"attached": True}
    assert json.loads(state_file(root, "s1").read_text()) == {"url": "http://127.0.0.1:9911/internal/team",
                                                              "token": "tst_abc"}
    if os.name != "nt":
        assert state_file(root, "s1").stat().st_mode & 0o777 == 0o600
        assert state_file(root, "s1").parent.stat().st_mode & 0o777 == 0o700
    router.team_solo_attach(ctx, {"session_id": "s1", "token": "tst_new"})  # 重签覆盖，不留 .tmp
    assert json.loads(state_file(root, "s1").read_text())["token"] == "tst_new"
    assert [p.name for p in state_file(root, "s1").parent.iterdir()] == ["s1.json"]
    router.team_solo_detach(ctx, {"session_id": "s1"})
    assert not state_file(root, "s1").exists()
    router.team_solo_detach(ctx, {"session_id": "s1"})  # 可重入


def test_attach_hands_file_and_both_dirs_to_the_operator(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Server 以 root 写的：state/team、state/team/solo 两级目录和状态文件都显式交给 operator 的 uid/gid，模式 700 / 600。"""
    router, ctx, root = make_router(tmp_path)
    ctx.operator.unix_uid, ctx.operator.unix_gid = 40123, 40124
    calls: list[tuple[str, int, int]] = []

    def record(fd: int, uid: int, gid: int) -> None:  # 按 fd 交属主：从 /proc 反查是哪个路径
        rel = str(Path(os.readlink(f"/proc/self/fd/{fd}")).relative_to(root))
        if (rel, uid, gid) not in calls:
            calls.append((rel, uid, gid))

    monkeypatch.setattr("os.fchown", record)
    router.team_solo_attach(ctx, {"session_id": "s1", "token": "tst_abc"})
    assert calls == [
        ("state/team", 40123, 40124),
        ("state/team/solo", 40123, 40124),
        ("state/team/solo/s1.json.tmp", 40123, 40124),  # 改名前就已是 operator 的
    ]
    assert state_file(root, "s1").parent.parent.stat().st_mode & 0o777 == 0o700
    assert state_file(root, "s1").parent.stat().st_mode & 0o777 == 0o700
    assert state_file(root, "s1").stat().st_mode & 0o777 == 0o600


def test_attach_does_not_follow_operator_symlinks(tmp_path: Path) -> None:
    """state/ 归 operator：把 state/team 换成指向别处的软链，root 写令牌不能写到软链指向的地方。"""
    router, ctx, root = make_router(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (root / "state").mkdir(parents=True, exist_ok=True)
    (root / "state" / "team").symlink_to(outside)
    with pytest.raises(OSError):
        router.team_solo_attach(ctx, {"session_id": "s1", "token": "tst_abc"})
    assert list(outside.iterdir()) == []


def test_attach_rejects_bad_params(tmp_path: Path) -> None:
    router, ctx, _ = make_router(tmp_path)
    for params in ({"token": "t"}, {"session_id": "../x", "token": "t"}, {"session_id": "a/b", "token": "t"},
                   {"session_id": "s1"}):
        with pytest.raises(RpcError):
            router.team_solo_attach(ctx, params)


def run_script(messages: list[dict], home: Path, session_id: str) -> dict:
    proc = subprocess.run([sys.executable, str(SCRIPT), "--session", session_id],
                          input="".join(json.dumps(m) + "\n" for m in messages), capture_output=True, text=True,
                          env={**os.environ, "HOME": str(home), "KWORK_TEAM_URL": "", "KWORK_TEAM_TOKEN": ""},
                          timeout=60)
    assert TOKEN not in proc.stdout and TOKEN not in proc.stderr
    return {json.loads(line).get("id"): json.loads(line) for line in proc.stdout.splitlines()}


def test_session_mode_reads_token_per_call_and_missing_file_is_unavailable(tmp_path: Path) -> None:
    node = FakeNode()
    router, ctx, root = make_router(tmp_path)
    out = run_script([call(1, "issue_get", {})], root / "home", "s1")
    assert payload(out[1])["code"] == "UNAVAILABLE"  # 没 attach = 没开
    state_file(root, "s1").parent.mkdir(parents=True)
    state_file(root, "s1").write_text(json.dumps({"url": node.url, "token": TOKEN}))
    out = run_script([call(1, "issue_get", {"issue_id": "S-1"})], root / "home", "s1")
    assert payload(out[1]) == {"echo": "issue_get", "args": {"issue_id": "S-1"}}
    assert [b["token"] for _, b in node.requests] == [TOKEN]
    state_file(root, "s1").write_text(json.dumps({"url": node.url, "token": "tst_revoked"}))
    out = run_script([call(1, "issue_get", {})], root / "home", "s1")
    assert payload(out[1])["code"] == "team_run_token_invalid"
