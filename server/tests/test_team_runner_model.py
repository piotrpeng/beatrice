"""数字员工的模型：没选用目录默认，选了目录里没有的直接按模型不可用失败。"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from awb_common.engine import models
from awb_node.team.runner import EngineError, TeamRunner

CATALOG = {"models": [{"id": "glm-5.3-flash"}, {"id": "gpt-6-sol"}], "default": None}


def _runner() -> TeamRunner:
    return TeamRunner(resources=lambda: None, settings=SimpleNamespace(), store=None, ccmgr=None, codex=None, credential="")


def test_resolve_model(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(models, "list_models", lambda **_: CATALOG)
    runner = _runner()
    assert runner.resolve_model(None, "claude", "") == "glm-5.3-flash"
    assert runner.resolve_model(None, "claude", "gpt-6-sol") == "gpt-6-sol"
    with pytest.raises(EngineError) as err:
        runner.resolve_model(None, "claude", "acc-no-such-model")
    assert err.value.reason == "agent_error.model_not_found_or_unavailable"


def test_resolve_model_passes_through_when_catalog_unreadable(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(**_: object) -> dict:
        raise RuntimeError("gateway down")

    monkeypatch.setattr(models, "list_models", boom)
    assert _runner().resolve_model(None, "claude", "anything") == "anything"
