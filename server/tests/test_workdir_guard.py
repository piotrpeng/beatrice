#!/usr/bin/env python3
"""两座 Agent 桥共用的工作目录门禁。

桥是 operator 可控输入:上行帧里的工作目录由桌面客户端填。不验等于让改过的客户端
自己点名 cwd —— 可以指向 fs RPC 明令拒绝的 ``state/`` 运行时树,也绕开工作区配额
与改动集口径。

两座桥的字段名不同(cc-mgr 是 cwd / additionalDirectories,codex 是 cwd /
runtimeWorkspaceRoots / cwds),所以字段集由各自的桥声明;这组用例两套字段各验一遍,
免得只有一边接上了门禁。
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.session.ccmgr import _WORKDIR_FIELDS as CCMGR_FIELDS  # noqa: E402
from awb_node.session.codex_host import _WORKDIR_FIELDS as CODEX_FIELDS  # noqa: E402
from awb_node.session.workdir_guard import (  # noqa: E402
    WorkdirEscape,
    assert_workdir_within_operator,
    check_workdir_frame,
)

ROOT = "/data/operators/x"
INSIDE = f"{ROOT}/workspaces/default"
# fs RPC 明令拒绝的运行时树(fs.assert_not_operator_state)。帧级不验的话,改过的
# 客户端可以把会话 cwd 直接指到这里。
STATE = f"{ROOT}/state/ccmgr"

#: (桥的名字, 字段集, 该桥的一个"开新一轮"方法名)
BRIDGES = [
    ("cc-mgr", CCMGR_FIELDS, "query/start"),
    ("codex", CODEX_FIELDS, "thread/start"),
]


def test_accepts_path_inside_operator_workspaces() -> None:
    assert_workdir_within_operator(ROOT, INSIDE)
    assert_workdir_within_operator(ROOT, f"{ROOT}/workspaces/proj/.cindy-worktrees/w1")


def test_rejects_virtual_and_relative() -> None:
    """awb:// / ssh:// 这类虚拟路径必须在桥这里就被挡下,而不是漏到引擎那边报天书。"""
    for bad in ("awb://default", "ssh://host/dir", "default", ""):
        with pytest.raises(WorkdirEscape) as ei:
            assert_workdir_within_operator(ROOT, bad)
        assert ei.value.code == "workdir_unsupported", bad


def test_rejects_escape() -> None:
    for bad in (
        "/etc",
        "/data/operators/other/workspaces/default",
        f"{ROOT}/home/.xdt-server",
        f"{ROOT}/workspaces/../home",
        STATE,
    ):
        with pytest.raises(WorkdirEscape) as ei:
            assert_workdir_within_operator(ROOT, bad)
        assert ei.value.code == "workdir_escape", bad


def test_error_message_names_the_field_and_the_path() -> None:
    """只断流的话桌面看不出是哪个字段的哪个路径越界 —— 消息里两样都要有。"""
    with pytest.raises(WorkdirEscape) as ei:
        assert_workdir_within_operator(ROOT, "/etc", field="additionalDirectories")
    assert "additionalDirectories" in str(ei.value)
    assert "/etc" in str(ei.value)


@pytest.mark.parametrize(("name", "fields", "method"), BRIDGES)
def test_bridge_frame_allows_cwd_inside_workspaces(name: str, fields, method: str) -> None:
    frame: dict[str, Any] = {"id": 1, "method": method, "params": {"cwd": INSIDE}}
    assert check_workdir_frame(frame, ROOT, fields=fields) is True


@pytest.mark.parametrize(("name", "fields", "method"), BRIDGES)
def test_bridge_frame_rejects_escaping_cwd(name: str, fields, method: str) -> None:
    frame: dict[str, Any] = {"id": 1, "method": method, "params": {"cwd": "/etc"}}
    with pytest.raises(WorkdirEscape) as ei:
        check_workdir_frame(frame, ROOT, fields=fields)
    assert ei.value.code == "workdir_escape"


@pytest.mark.parametrize(("name", "fields", "method"), BRIDGES)
def test_bridge_frame_rejects_operator_state_tree(name: str, fields, method: str) -> None:
    frame: dict[str, Any] = {"id": 1, "method": method, "params": {"cwd": STATE}}
    with pytest.raises(WorkdirEscape) as ei:
        check_workdir_frame(frame, ROOT, fields=fields)
    assert ei.value.code == "workdir_escape"


@pytest.mark.parametrize(("name", "fields", "method"), BRIDGES)
def test_bridge_frame_leaves_pathless_frames_alone(name: str, fields, method: str) -> None:
    """不带路径字段的帧仍是纯中继(不因为方法名而误判)。"""
    frame: dict[str, Any] = {"id": 3, "method": method, "params": {"sessionId": "s"}}
    assert check_workdir_frame(frame, ROOT, fields=fields) is False
    # 回给 daemon 的 response 不带 method,也不该被当成请求验
    assert check_workdir_frame({"id": 4, "result": {}}, ROOT, fields=fields) is False


def test_ccmgr_extra_options_cwd_is_checked() -> None:
    """daemon 把 extraOptions spread 到 SDK options 最后一位,它能盖掉顶层 cwd。

    只验顶层的话,顶层填一个合法路径、extraOptions 里塞真路径就整个绕过去了。
    """
    frame: dict[str, Any] = {
        "type": "request",
        "id": 2,
        "method": "query/start",
        "params": {"cwd": INSIDE, "extraOptions": {"cwd": "/etc"}},
    }
    with pytest.raises(WorkdirEscape) as ei:
        check_workdir_frame(frame, ROOT, fields=CCMGR_FIELDS)
    assert ei.value.code == "workdir_escape"


def test_ccmgr_additional_directories_are_checked() -> None:
    """additionalDirectories 是 SDK 在 cwd 之外的可访问范围,同样要钉在工作区里。"""
    frame: dict[str, Any] = {
        "type": "request",
        "id": 2,
        "method": "query/start",
        "params": {"cwd": INSIDE, "additionalDirectories": [INSIDE, "/etc"]},
    }
    with pytest.raises(WorkdirEscape) as ei:
        check_workdir_frame(frame, ROOT, fields=CCMGR_FIELDS)
    assert ei.value.code == "workdir_escape"


def test_codex_runtime_workspace_roots_are_checked() -> None:
    """只验 cwd 会留一条把别处目录挂进沙箱的口子。"""
    for method in ("thread/start", "thread/resume", "thread/fork", "turn/start"):
        ok: dict[str, Any] = {
            "id": 2,
            "method": method,
            "params": {"cwd": INSIDE, "runtimeWorkspaceRoots": [INSIDE]},
        }
        assert check_workdir_frame(ok, ROOT, fields=CODEX_FIELDS) is True

        bad: dict[str, Any] = {
            "id": 2,
            "method": method,
            "params": {"cwd": INSIDE, "runtimeWorkspaceRoots": ["/etc"]},
        }
        with pytest.raises(WorkdirEscape) as ei:
            check_workdir_frame(bad, ROOT, fields=CODEX_FIELDS)
        assert ei.value.code == "workdir_escape"


def test_codex_skills_list_nested_cwd_is_checked() -> None:
    """skills/list 的 cwds 与 perCwdExtraUserRoots[].cwd 也要验。"""
    frame: dict[str, Any] = {
        "id": 5,
        "method": "skills/list",
        "params": {
            "cwds": [f"{ROOT}/workspaces/a"],
            "perCwdExtraUserRoots": [{"cwd": "/etc", "extraUserRoots": []}],
        },
    }
    with pytest.raises(WorkdirEscape) as ei:
        check_workdir_frame(frame, ROOT, fields=CODEX_FIELDS)
    assert ei.value.code == "workdir_escape"


def test_codex_extra_user_roots_are_not_workdirs() -> None:
    """extraUserRoots 是 $CODEX_HOME 下的技能目录,本来就不在工作区里,不能误拦。"""
    frame: dict[str, Any] = {
        "id": 6,
        "method": "skills/list",
        "params": {
            "cwds": [INSIDE],
            "perCwdExtraUserRoots": [
                {"cwd": INSIDE, "extraUserRoots": [f"{ROOT}/home/.codex/skills"]}
            ],
        },
    }
    assert check_workdir_frame(frame, ROOT, fields=CODEX_FIELDS) is True
