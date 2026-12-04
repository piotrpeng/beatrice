"""管理类 RPC 的 engine / scope 必填：缺了报错，不替调用方兜底成 claude / 服务范围。"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
for sub in ("", "shared", "control-plane"):
    path = str(_SERVER / sub) if sub else str(_SERVER)
    if path not in sys.path:
        sys.path.insert(0, path)

from awb_common.admin.admin_service import _engine_from_params  # noqa: E402
from awb_common.node_ops import NodeOperations, NodeOpsError  # noqa: E402
from awb_cp.service import ControlPlaneError, _model_engine  # noqa: E402


@pytest.mark.parametrize("params", [{}, {"engine": ""}, {"engine": "gemini"}])
def test_engine_is_required(params: dict) -> None:
    with pytest.raises(ValueError):
        _engine_from_params(dict(params))
    with pytest.raises(ControlPlaneError):
        _model_engine(dict(params))


@pytest.mark.parametrize("method", ["model_connection_test", "effort_probe", "effort_probe_clear"])
def test_node_engine_rpcs_require_engine(method: str) -> None:
    ops = NodeOperations.__new__(NodeOperations)
    params = {"model_id": "m"} if method == "model_connection_test" else {}
    with pytest.raises(NodeOpsError) as ei:
        getattr(ops, method)(params)
    assert ei.value.code == "bad_params"


@pytest.mark.parametrize("params", [{}, {"scope": ""}, {"user_id": "u1"}, {"scope": "bogus"}])
def test_log_scope_is_required(params: dict) -> None:
    ops = NodeOperations.__new__(NodeOperations)
    with pytest.raises(NodeOpsError):
        ops._log_scope(dict(params))
