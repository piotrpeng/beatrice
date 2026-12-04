"""节点侧：Claude 的转录按工作目录存，任务换项目目录变了就不续接、改用完整提示词；Codex 不看目录。"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from awb_node.session import operator_path
from awb_node.team.runner import TeamRunner


def _request(monkeypatch: pytest.MonkeyPatch, tmp_path, engine: str, resume: dict, cwd: str):  # noqa: ANN001, ANN202
    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None, credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, eng, model: model)
    payload = {"run_id": "r1", "builtin_tools": {"ssh": False, "docs": False}, "engine": engine, "model": "m", "run_token": "t", "prompt": "RESUMED",
               "fresh_prompt": "FRESH", "resume": resume}
    return runner.build_turn_request(SimpleNamespace(), payload, cwd=cwd, node_session_id="s", ssh=None)


def test_claude_drops_session_when_work_dir_moved(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:  # noqa: ANN001
    old, new = tmp_path / "team-s-1", tmp_path / "project"
    got = _request(monkeypatch, tmp_path, "claude", {"session_id": "sdk-1", "work_dir": str(old)}, str(new))
    assert got.resume_id is None and got.prompt == "FRESH"


def test_claude_keeps_session_in_the_same_dir_even_through_a_symlink(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:  # noqa: ANN001
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real)
    got = _request(monkeypatch, tmp_path, "claude", {"session_id": "sdk-1", "work_dir": str(real)}, str(link))
    assert got.resume_id == "sdk-1" and got.prompt == "RESUMED"


def test_codex_keeps_session_when_work_dir_moved(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:  # noqa: ANN001
    got = _request(monkeypatch, tmp_path, "codex", {"session_id": "th-1", "work_dir": str(tmp_path / "old")},
                   str(tmp_path / "new"))
    assert got.resume_id == "th-1" and got.prompt == "RESUMED"


def test_no_prior_session_or_no_recorded_dir_changes_nothing(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:  # noqa: ANN001
    fresh = _request(monkeypatch, tmp_path, "claude", {"session_id": None, "work_dir": str(tmp_path / "old")},
                     str(tmp_path / "new"))
    assert fresh.resume_id is None and fresh.prompt == "RESUMED"
    no_dir = _request(monkeypatch, tmp_path, "claude", {"session_id": "sdk-1", "work_dir": None}, str(tmp_path / "new"))
    assert no_dir.resume_id == "sdk-1" and no_dir.prompt == "RESUMED"


@pytest.mark.parametrize(("engine", "filename"), [("codex", "AGENTS.md"), ("claude", "CLAUDE.md"), ("claude", ".claude/CLAUDE.md")])
def test_project_instructions_in_turn_request(monkeypatch, tmp_path, engine, filename):
    path = tmp_path / filename
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(b"rules")
    request = _request(monkeypatch, tmp_path, engine, {}, str(tmp_path))
    assert {"kind": "instruction_file", "name": filename, "size_bytes": 5, "delivery": "available"} in request.context_sources
