"""团队 SVN 项目在节点上的两步（ADR-0039）：开工 checkout / update 员工自己那份工作副本，收尾收集这次的提交和没提交的改动。

开发工作区没有 svn：远程命令换成按命令内容回放的假 exec，核对发出去的命令和对 ``svn --xml`` 输出的解析；
真 svn 在 lab 靶机上由 W-1143 跑。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from awb_node.team import svn
from awb_node.team.runner import RunExecution, TeamRunner

INFO = '<?xml version="1.0"?><info><entry kind="dir" path="." revision="{rev}"><url>svn://ic/usb/trunk</url></entry></info>'
LOG = """<?xml version="1.0"?><log>
<logentry revision="41"><author>emp-a</author><date>2026-11-09T01:00:00.000000Z</date><msg>USB-12 fix clock gate</msg></logentry>
<logentry revision="42"><author>bob</author><date>2026-11-09T02:00:00.000000Z</date><msg>USB-123 unrelated</msg></logentry>
<logentry revision="43"><author>emp-a</author><date>2026-11-09T03:00:00.000000Z</date><msg>tb: more cases (usb-12)</msg></logentry>
</log>"""
STATUS = """<?xml version="1.0"?><status><target path="/home/a/kwork/wc">
<entry path="/home/a/kwork/wc/rtl/top.v"><wc-status item="modified" props="none" revision="40"/></entry>
<entry path="/home/a/kwork/wc/tb/new_tb.sv"><wc-status item="unversioned" props="none"/></entry>
<entry path="/home/a/kwork/wc/ext"><wc-status item="external" props="none"/></entry>
</target></status>"""


class FakeExec:
    def __init__(self, replies: list[tuple[str, dict[str, Any]]]) -> None:
        self.replies, self.calls = replies, []

    def __call__(self, host: str, command: str, *, timeout: float, max_output_bytes: int) -> dict[str, Any]:
        self.calls.append((host, command, timeout))
        for needle, reply in self.replies:
            if needle in command:
                return {"stdout": "", "stderr": "", "exitCode": 0, **reply}
        raise AssertionError(f"unexpected command {command!r}")


def test_prepare_checks_out_the_first_time_and_reports_the_copy_and_revision() -> None:
    fake = FakeExec([("svn checkout", {"stdout": "/home/a/kwork/wc\n" + INFO.format(rev=40)})])
    got = svn.prepare(fake, "etx", "svn://ic/usb/trunk", "tp-1-2", "op_a")
    assert got == {"path": "/home/a/kwork/wc", "revision": 40}
    host, command, timeout = fake.calls[0]
    assert host == "etx" and timeout == svn.SYNC_TIMEOUT_SEC
    # 一次 sh -c：有副本就 update，没有才 checkout；语言固定、不交互、目录名按资源 + 员工 + 地址
    assert command.startswith("sh -c ") and "LC_ALL=C" in command and "--non-interactive" in command
    assert "svn update" in command and svn.copy_dir_name("tp-1-2", "op_a", "svn://ic/usb/trunk") in command


def test_prepare_surfaces_svns_own_error() -> None:
    fake = FakeExec([("svn checkout", {"exitCode": 1, "stderr": "svn: E170013: Unable to connect to a repository"})])
    with pytest.raises(svn.SvnError, match="E170013: Unable to connect"):
        svn.prepare(fake, "etx", "svn://ic/usb/trunk", "tp-1-2", "op_a")


def test_copy_dir_is_per_employee_and_changes_with_the_url() -> None:
    a = svn.copy_dir_name("tp-1-2", "op_a", "svn://ic/usb/trunk")
    assert a == svn.copy_dir_name("tp-1-2", "op_a", "svn://ic/usb/trunk")
    assert a != svn.copy_dir_name("tp-1-2", "op_a", "svn://ic/usb/b1")
    # 两名员工登记同一个远程账号：同一个 home 下也各是各的副本
    assert a != svn.copy_dir_name("tp-1-2", "op_b", "svn://ic/usb/trunk")
    assert a.startswith("tp-1-2-op_a-")


def test_collect_keeps_commits_naming_the_issue_and_lists_uncommitted_changes() -> None:
    fake = FakeExec([("svn info", {"stdout": INFO.format(rev=43)}), ("svn log", {"stdout": LOG}),
                     ("svn status", {"stdout": STATUS})])
    got = svn.collect(fake, "etx", "svn://ic/usb/trunk", "/home/a/kwork/wc", start=40, issue_key="USB-12")
    assert [r["revision"] for r in got["revisions"]] == [41, 43]
    assert got["revisions"][0] == {"revision": 41, "author": "emp-a", "date": "2026-11-09T01:00:00.000000Z",
                                   "message": "USB-12 fix clock gate"}
    assert got["uncommitted"] == ["rtl/top.v", "tb/new_tb.sv"]
    assert got["url"] == "svn://ic/usb/trunk" and got["path"] == "/home/a/kwork/wc"
    assert any("-r 41:43" in c for _, c, _ in fake.calls)


def test_collect_skips_the_log_when_nothing_new_or_no_issue() -> None:
    fake = FakeExec([("svn info", {"stdout": INFO.format(rev=40)}), ("svn status", {"stdout": STATUS})])
    assert svn.collect(fake, "etx", "u", "/home/a/kwork/wc", start=40, issue_key="USB-12")["revisions"] == []
    fake = FakeExec([("svn info", {"stdout": INFO.format(rev=45)}), ("svn status", {"stdout": STATUS})])
    assert svn.collect(fake, "etx", "u", "/home/a/kwork/wc", start=40, issue_key="")["revisions"] == []
    assert not any("svn log" in c for _, c, _ in fake.calls)


def test_runner_prepares_the_copy_and_points_kwork_ssh_at_it(tmp_path, monkeypatch) -> None:  # noqa: ANN001
    fake = FakeExec([("svn checkout", {"stdout": "/home/a/kwork/wc\n" + INFO.format(rev=40)})])
    runner = SimpleNamespace(materialize_skills=lambda *a: None, apply_disabled_skills=lambda *a: None,
                             _workspace=lambda op, name: SimpleNamespace(path=tmp_path / name),
                             ssh_exec=lambda op, payload, cwd: fake)
    payload = {"run_id": "trn_1", "workspace": {"type": "svn", "workspace": "tp-1-2",
                                                "svn": {"host_id": "etx", "url": "svn://ic/usb/trunk",
                                                        "issue_key": "USB-12"}}}
    got = TeamRunner.prepare_workspace(runner, SimpleNamespace(id="op_a"), payload)
    assert got["cwd"] == str(tmp_path / "tp-1-2")
    assert svn.copy_dir_name("tp-1-2", "op_a", "svn://ic/usb/trunk") in fake.calls[0][1]
    assert got["ssh"] == {"host_id": "etx", "dir": "/home/a/kwork/wc"}
    assert got["svn"] == {"host_id": "etx", "url": "svn://ic/usb/trunk", "issue_key": "USB-12",
                          "path": "/home/a/kwork/wc", "start": 40}


def test_runner_reports_a_collect_failure_instead_of_dropping_it() -> None:
    def broken(*_a: Any, **_k: Any) -> dict[str, Any]:
        raise RuntimeError("ssh helper unreachable")

    runner = SimpleNamespace(ssh_exec=lambda op, payload, cwd: broken)
    prepared = {"cwd": "/tmp/work", "svn": {"host_id": "etx", "url": "svn://ic/usb/trunk", "path": "/p", "start": 1, "issue_key": "X-1"}}
    assert TeamRunner.collect_svn(runner, SimpleNamespace(), {}, prepared) == {
        "url": "svn://ic/usb/trunk", "error": "ssh helper unreachable"}


def test_wrap_up_sends_the_svn_result_with_the_final_report() -> None:
    from awb_node.team.engines import TurnResult

    posts: list[tuple[str, dict[str, Any]]] = []
    collected = {"url": "u", "path": "/p", "revisions": [{"revision": 41}], "uncommitted": []}
    runner = SimpleNamespace(cp=SimpleNamespace(post=lambda path, body, **_: posts.append((path, body)) or {}),
                             record_usage=lambda *a: None,
                             collect_svn=lambda op, payload, prepared: collected,
                             ssh_helper=SimpleNamespace(stop_team_tools=lambda *a: None))
    ex = RunExecution(runner, {"run_id": "trn_abcdef123456", "engine": "codex"})  # type: ignore[arg-type]
    ex._wrap_up(SimpleNamespace(), TurnResult(output="done"), SimpleNamespace(session_id=None), node_session_id=None,
                cwd=None, branch=None, prepared={"svn": {"url": "u"}}, gc_dir=None)
    assert posts[-1][0].endswith("/complete") and posts[-1][1]["svn"] == collected
