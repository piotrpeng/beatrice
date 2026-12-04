"""节点侧数字员工管理操作（awb_node/team/employee_ops.py）。"""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import awb_node.model_oneshot as oneshot_mod
from awb_common.config import Settings
from awb_common.engine import models as modelsmod
from awb_common.node_ops import NodeOpsError
from awb_node import rpc as rpc_mod
from awb_node.team import ADMIN_MODULES, employee_ops, install_admin_handlers


def _setup(tmp_path: Path, *, uid: int | None = None, gid: int | None = None, home: bool = True):
    root = tmp_path / "operators" / "emp-a"
    if home:
        (root / "home").mkdir(parents=True)
    op = SimpleNamespace(id="op_1", name="user_emp", personal_root=str(root),
                         unix_uid=os.getuid() if uid is None else uid, unix_gid=os.getgid() if gid is None else gid)

    def resolve(params: dict[str, Any]) -> Any:
        if params["user_id"] != "user_emp":
            raise NodeOpsError("user not found", "not_found")
        return op

    node_ops = SimpleNamespace(store=None, ccmgr=None, codex=None, settings=Settings(data_dir=tmp_path / "data"),
                               _operator=resolve, extra_handlers={})
    return node_ops, op, root / "home" / ".ssh"


def test_installed_into_node_admin_handlers(tmp_path: Path) -> None:
    assert "employee_ops" in ADMIN_MODULES
    node_ops, _, _ = _setup(tmp_path)
    install_admin_handlers(node_ops)
    assert {"team_oneshot", "team_draft", "team_models", "team_quota_charge", "team_ssh_host_list", "team_ssh_host_add", "team_ssh_host_update",
            "team_ssh_host_remove", "team_ssh_host_test"} <= set(node_ops.extra_handlers)


def test_ssh_host_add_lands_in_employee_home_owned_by_it(tmp_path: Path, monkeypatch) -> None:
    node_ops, op, ssh_dir = _setup(tmp_path)
    probes: list[tuple[str, str, dict]] = []

    def fake_call(self, ctx, method, args=None):  # noqa: ANN001 - 探测在沙箱里跑，这里替身
        probes.append((ctx.operator.name, method, args or {}))
        return {"loginShell": "/bin/bash"} if method == "probe" else None

    monkeypatch.setattr(rpc_mod.RpcRouter, "_ssh_call", fake_call)
    h = employee_ops.admin_handlers(node_ops)
    host = {"user_id": "user_emp", "id": "web", "host": "10.0.0.1", "port": 22, "user": "deploy",
            "auth": "password", "secret": "pw"}
    assert h["team_ssh_host_add"](host) == {"id": "web", "added": True}
    assert probes[0][:2] == ("user_emp", "probe") and probes[0][2]["home"] == str(ssh_dir.parent)
    hosts = json.loads((ssh_dir / "hosts.json").read_text())
    assert [(x["id"], x["host"], x.get("loginShell")) for x in hosts] == [("web", "10.0.0.1", "/bin/bash")]
    assert "pw" not in (ssh_dir / "hosts.json").read_text()
    for path, mode in ((ssh_dir, 0o700), (ssh_dir / "hosts.json", 0o600), (ssh_dir / "keys", 0o700)):
        st = path.stat()
        assert stat.S_IMODE(st.st_mode) == mode, path
        assert (st.st_uid, st.st_gid) == (op.unix_uid, op.unix_gid), path
    secret = next((ssh_dir / "keys").iterdir())
    assert stat.S_IMODE(secret.stat().st_mode) == 0o600 and secret.read_text() == "pw"

    assert [x["id"] for x in h["team_ssh_host_list"]({"user_id": "user_emp"})["hosts"]] == ["web"]
    h["team_ssh_host_update"]({**host, "secret": "", "new_id": "web2", "host": "10.0.0.2"})
    assert [x["id"] for x in h["team_ssh_host_list"]({"user_id": "user_emp"})["hosts"]] == ["web2"]
    h["team_ssh_host_test"]({"user_id": "user_emp", "id": "web2"})
    assert probes[-1][2]["secret"] == "pw"  # 已存主机重测不用再给密码
    h["team_ssh_host_remove"]({"user_id": "user_emp", "id": "web2"})
    assert h["team_ssh_host_list"]({"user_id": "user_emp"})["hosts"] == []


def test_ssh_dir_chowned_to_employee_uid(tmp_path: Path, monkeypatch) -> None:
    node_ops, _, ssh_dir = _setup(tmp_path, uid=30003, gid=30004)
    import awb_common.ownership as own

    touched: list[tuple[Any, Any, Any]] = []
    monkeypatch.setattr(own, "chown_fd_to_operator",
                        lambda fd, *, uid, gid, mode=None: touched.append((uid, gid, mode)))
    monkeypatch.setattr(rpc_mod.RpcRouter, "_ssh_call", lambda self, ctx, method, args=None: {})
    monkeypatch.setattr(rpc_mod.fsmod, "add_ssh_host", lambda ssh_dir, **kw: {"uid": kw["uid"], "gid": kw["gid"]})
    out = employee_ops.admin_handlers(node_ops)["team_ssh_host_add"](
        {"user_id": "user_emp", "id": "w", "host": "h", "user": "u", "auth": "password", "secret": "s"})
    assert touched == [(30003, 30004, 0o700)] and ssh_dir.is_dir()
    assert out == {"uid": 30003, "gid": 30004}  # hosts.json / 密钥也按它的 UID/GID 写


def test_symlinked_ssh_dir_refused_before_root_touches_it(tmp_path: Path) -> None:
    """员工把自己的 ~/.ssh 换成指向别处的软链：入口直接报错，root 不会顺着它建目录、写 hosts.json / 密钥。"""
    node_ops, _, ssh_dir = _setup(tmp_path)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    if ssh_dir.exists():
        ssh_dir.rmdir()
    ssh_dir.symlink_to(elsewhere)
    with pytest.raises(NodeOpsError) as err:
        employee_ops.admin_handlers(node_ops)["team_ssh_host_add"](
            {"user_id": "user_emp", "id": "w", "host": "h", "user": "u", "auth": "password", "secret": "s"})
    assert err.value.code == "fs_path_escape"
    assert list(elsewhere.iterdir()) == []


def test_ssh_errors_are_node_ops_errors(tmp_path: Path, monkeypatch) -> None:
    node_ops, _, _ = _setup(tmp_path, home=False)
    h = employee_ops.admin_handlers(node_ops)
    with pytest.raises(NodeOpsError) as err:
        h["team_ssh_host_add"]({"user_id": "user_emp", "id": "w", "host": "h", "auth": "password", "secret": "s"})
    assert err.value.code == "team_employee_unprovisioned"
    assert not (tmp_path / "operators" / "emp-a").exists()  # 不替它建 HOME

    node_ops, _, _ = _setup(tmp_path / "b")
    h = employee_ops.admin_handlers(node_ops)
    with pytest.raises(NodeOpsError) as err:
        h["team_ssh_host_add"]({"user_id": "user_emp", "id": "w", "host": "h", "auth": "password", "secret": ""})
    assert err.value.code == "ssh_missing_secret"
    with pytest.raises(NodeOpsError) as err:
        h["team_ssh_host_list"]({})
    assert err.value.code == "bad_params"


def test_oneshot_runs_as_that_user(tmp_path: Path, monkeypatch) -> None:
    node_ops, op, _ = _setup(tmp_path)
    calls: list[dict[str, Any]] = []

    def fake(store, operator, **kw):  # noqa: ANN001
        calls.append({"operator": operator, **kw})
        if kw["prompt"] == "fail":
            raise oneshot_mod.OneShotError("rate limited", "rate_limited", 429)
        return {"text": "{}", "model": "m"}

    monkeypatch.setattr(oneshot_mod, "run_oneshot", fake)
    h = employee_ops.admin_handlers(node_ops)
    assert h["team_oneshot"]({"user_id": "user_emp", "prompt": "draft", "engine": "codex"})["text"] == "{}"
    assert calls[0]["operator"] is op and calls[0]["engine"] == "codex" and calls[0]["max_tokens"] == 1024
    with pytest.raises(NodeOpsError) as err:
        h["team_oneshot"]({"user_id": "user_emp", "prompt": "fail", "engine": "claude"})
    assert err.value.code == "rate_limited"
    with pytest.raises(NodeOpsError) as err:
        h["team_oneshot"]({"user_id": "user_emp", "prompt": "x", "engine": "claude-code"})
    assert err.value.code == "bad_params"

    # 起草：用表单里选的模型、走 long_form；模型必填
    assert h["team_draft"]({"user_id": "user_emp", "prompt": "draft", "engine": "claude", "model": "m1"})["text"] == "{}"
    assert (calls[-1]["operator"], calls[-1]["model"], calls[-1]["max_tokens"], calls[-1]["long_form"]) == (op, "m1", 8192, True)
    with pytest.raises(NodeOpsError) as err:
        h["team_draft"]({"user_id": "user_emp", "prompt": "draft", "engine": "claude", "model": " "})
    assert err.value.code == "bad_params"


def test_models_filtered_by_that_user(tmp_path: Path, monkeypatch) -> None:
    node_ops, op, _ = _setup(tmp_path)
    seen: list[tuple[Any, str]] = []

    def fake(*, operator, engine, **_):  # noqa: ANN001
        seen.append((operator, engine))
        return {"models": [{"id": "gpt-x", "display_name": "GPT X", "efforts": ["low"], "default_effort": "low"}],
                "default_model": "gpt-x"}

    monkeypatch.setattr(modelsmod, "list_models", fake)
    out = employee_ops.admin_handlers(node_ops)["team_models"]({"user_id": "user_emp", "engine": "codex"})
    assert seen == [(op, "codex")]
    assert out == {"engine": "codex", "default_model": "gpt-x", "error": None,
                   "models": [{"id": "gpt-x", "display_name": "GPT X", "efforts": ["low"], "default_effort": "low"}]}
