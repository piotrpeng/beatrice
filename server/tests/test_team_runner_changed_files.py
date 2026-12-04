"""运行结束上报带 ``changed_files``；SSH 凭证仅交给按运行授权的私有进程。"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from awb_common.store.types import Operator
from awb_node.team import repos, runner as runner_mod
from awb_node.team.engines import EngineError, TurnResult
from awb_node.team.runner import RunExecution, TeamRunner

GIT_ID = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x"}


def sh(cwd: Path, *args: str) -> str:
    env = {"PATH": os.environ["PATH"], "HOME": str(cwd), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID}
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture
def work(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    def fake_run_git(settings, operator, args, *, cwd, config, timeout):  # noqa: ANN001
        p = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=timeout,
                           env={"PATH": os.environ["PATH"], "HOME": str(tmp_path), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID})
        return p.returncode, p.stdout, p.stderr

    monkeypatch.setattr(repos, "run_git", fake_run_git)
    origin = tmp_path / "origin"
    origin.mkdir()
    sh(origin, "init", "-q", "-b", "main")
    for name in ("keep.txt", "old name.txt", "gone.txt"):
        (origin / name).write_text(f"{name}\n")
    sh(origin, "add", "-A")
    sh(origin, "commit", "-q", "-m", "init")
    clone = tmp_path / "clone"
    sh(tmp_path, "clone", "-q", str(origin), str(clone))
    sh(clone, "checkout", "-q", "-b", "agent/e/t1")
    op = Operator(id="op1", name="emp", display_name="Emp", personal_root=str(tmp_path), created_at="t")
    runner = SimpleNamespace(settings=None)
    return SimpleNamespace(origin=origin, clone=clone, op=op, runner=runner,
                           files=lambda **kw: TeamRunner.changed_files(runner, op, str(clone), **kw))


def test_lists_added_removed_and_both_sides_of_a_rename(work: SimpleNamespace) -> None:
    assert work.files(base_ref="origin/HEAD") == {"changed_files": []}
    sh(work.clone, "mv", "old name.txt", "new.txt")
    sh(work.clone, "rm", "-q", "gone.txt")
    (work.clone / "sub").mkdir()
    (work.clone / "sub" / "中文.txt").write_text("x\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "work")
    got = work.files(base_ref="origin/HEAD")
    assert sorted(got["changed_files"]) == sorted(["gone.txt", "new.txt", "old name.txt", "sub/中文.txt"])
    assert "changed_files_truncated" not in got


def test_base_is_the_merge_base_not_the_moving_tip(work: SimpleNamespace) -> None:
    (work.clone / "mine.txt").write_text("m\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "mine")
    (work.origin / "theirs.txt").write_text("t\n")
    sh(work.origin, "add", "-A")
    sh(work.origin, "commit", "-q", "-m", "theirs")
    sh(work.clone, "fetch", "-q", "origin")
    assert work.files(base_ref="origin/main") == {"changed_files": ["mine.txt"]}
    # 没给基点 / 基点不存在：退回 origin/HEAD、origin/main
    assert work.files(base_ref=None) == {"changed_files": ["mine.txt"]}
    assert work.files(base_ref="origin/nope") == {"changed_files": ["mine.txt"]}


def test_truncates_and_never_raises(work: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    for i in range(3):
        (work.clone / f"f{i}.txt").write_text("x\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "three")
    monkeypatch.setattr(runner_mod, "CHANGED_FILES_LIMIT", 2)
    got = work.files(base_ref="origin/HEAD")
    assert len(got["changed_files"]) == 2 and got["changed_files_truncated"] is True

    assert TeamRunner.changed_files(work.runner, work.op, str(work.clone / "missing"), base_ref="origin/HEAD") == {}
    sh(work.clone, "remote", "remove", "origin")
    assert work.files(base_ref="origin/HEAD") == {}


def _execution(work: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, result: Any, *, branch: str | None) -> list[tuple[str, dict]]:
    posts: list[tuple[str, dict]] = []
    def post(path: str, body: dict, **_kwargs: Any) -> dict:
        posts.append((path, body))
        if path.endswith("/claim"):
            assert body == {"run_token": "token-r1"}
            return {"accepted": True}
        if path.endswith("/start"):
            assert body["run_token"] == "token-r1"
            return {"status": "running"}
        return {}

    cp = SimpleNamespace(post=post)
    real = TeamRunner.changed_files

    runner = SimpleNamespace(
        cp=cp, settings=None, ccmgr=None, codex=None, gc=SimpleNamespace(enter=lambda op, p: None, leave=lambda *a: None),
        operator_for=lambda payload: work.op,
        prepare_workspace=lambda op, payload: {"cwd": str(work.clone), "workspace": "ws", "branch": branch,
                                               "repo": str(work.clone), "base_ref": "origin/HEAD"},
        create_session=lambda *a: "nsid", admit_payer=lambda *a: None,
        build_scoped_request=lambda *a, **k: SimpleNamespace(env={}),
        record_usage=lambda *a: None, commit_leftovers=lambda *a, **k: None,
        push_branch=lambda op, payload, prepared, br: {"ok": True, "sha": "abc"},
        changed_files=lambda *a, **k: real(SimpleNamespace(settings=None), *a, **k),
        store=SimpleNamespace(bind_usage_session=lambda *a: None),
    )
    monkeypatch.setattr(runner_mod, "MessageSink", lambda *a, **k: SimpleNamespace(
        close=lambda: None, session_id=None, work_dir=None, on_session=None))

    class Turn:
        def run(self) -> TurnResult:
            if isinstance(result, Exception):
                raise result
            return result

    monkeypatch.setattr(runner_mod, "make_turn", lambda *a, **k: Turn())
    run = RunExecution(runner, {"run_id": "r1", "run_token": "token-r1", "engine": "claude", "employee": {"user_id": "u"}})
    run.run()
    return posts


def test_complete_and_fail_reports_carry_changed_files(work: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    (work.clone / "x.txt").write_text("x\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "x")

    path, body = _execution(work, monkeypatch, TurnResult(output="done"), branch="agent/e/t1")[-1]
    assert path == "/node/v1/runs/r1/complete" and body["changed_files"] == ["x.txt"]
    assert body["push"] == {"ok": True, "sha": "abc"}

    # 失败的运行也推分支：做了一半的东西不留在工位里
    path, body = _execution(work, monkeypatch, EngineError("boom"), branch="agent/e/t1")[-1]
    assert path == "/node/v1/runs/r1/fail" and body["changed_files"] == ["x.txt"]
    assert body["push"] == {"ok": True, "sha": "abc"}

    # 不是 git 工位（没有任务分支）不带改动文件、不推
    _, body = _execution(work, monkeypatch, TurnResult(output="done"), branch=None)[-1]
    assert "changed_files" not in body and body["push"] is None


def _runner_with_home(tmp_path: Path) -> tuple[TeamRunner, Operator]:
    root = tmp_path / "op"
    (root / "home").mkdir(parents=True)
    op = Operator(id="op1", name="emp", display_name="Emp", personal_root=str(root), created_at="t",
                  unix_uid=os.getuid(), unix_gid=os.getgid(), home_dir=str(root / "home"))
    return TeamRunner(resources=lambda: None, settings=SimpleNamespace(), store=None, ccmgr=None, codex=None, credential=""), op


def test_project_ssh_credentials_stay_in_private_worker(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    runner, op = _runner_with_home(tmp_path)
    sent = []
    monkeypatch.setattr(runner, "_ssh_helper", SimpleNamespace(
        team_tool=lambda operator, run_id, cwd, frame: sent.append((operator, run_id, cwd, frame)) or {"content": []},
    ), raising=False)
    target = {"host_id": "project", "host": "example.com", "port": 22, "user": "deploy",
              "auth": "password", "secret": "private-password", "dir": "/srv/app"}
    calls = []

    def post(path, body):
        calls.append((path, body))
        return [target] if len(calls) == 1 else []

    monkeypatch.setattr(runner.cp, "post", post)
    payload = {"run_id": "r1", "run_token": "run-token"}
    for _ in range(2):
        result = runner._ssh_tool(op, payload, tmp_path, None, "ssh_list_hosts", {})
        assert "private-password" not in json.dumps(result)
    assert sent[0][3]["hosts"][0]["secret"] == "private-password"
    assert sent[0][3]["target"] == {"host": "project", "cwd": "/srv/app"}
    assert sent[1][3]["hosts"] == [] and sent[1][3]["target"] is None
    assert calls == [("/node/v1/runs/r1/ssh-targets", {"token": "run-token"})] * 2
    assert not (Path(op.personal_root) / "state").exists()


def test_concurrent_ssh_requests_reauthorize_after_waiting(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    runner, op = _runner_with_home(tmp_path)
    payload = {"run_id": "r1", "run_token": "run-token", "builtin_tools": {"ssh": True}}
    execution = RunExecution(runner, payload)
    execution.op = op
    execution.prepared = {"cwd": str(tmp_path)}
    execution._ssh_accepting.set()
    runner.executions["r1"] = execution
    entered_worker, release_worker, second_started = Event(), Event(), Event()
    inventory = [{"host_id": "project", "host": "example.test", "user": "deploy",
                  "auth": "password", "secret": "synthetic"}]
    received = []
    monkeypatch.setattr(runner.cp, "post", lambda *_a, **_kw: list(inventory))

    def team_tool(_op, _run_id, _cwd, frame):
        received.append(frame)
        if len(received) == 1:
            entered_worker.set()
            assert release_worker.wait(5)
        return {"content": []}

    monkeypatch.setattr(runner, "_ssh_helper", SimpleNamespace(team_tool=team_tool), raising=False)
    body = {"token": "run-token", "name": "ssh_list_hosts", "args": {}}

    def second():
        second_started.set()
        return runner.proxy_ssh(body)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(runner.proxy_ssh, body)
        assert entered_worker.wait(5)
        second_result = pool.submit(second)
        assert second_started.wait(5)
        try:
            assert len(received) == 1
            inventory.clear()
        finally:
            release_worker.set()
        first.result(timeout=5)
        second_result.result(timeout=5)
    assert [len(frame["hosts"]) for frame in received] == [1, 0]
