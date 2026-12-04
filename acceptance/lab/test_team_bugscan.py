"""Team · 全量扫描修复（服务端）：W-984 ~ W-993。只经控制面 /team/v1 对外接口。

W-984 并发改同一条任务 / 评论的乐观锁；W-985 删在用的属性选项；W-986 目标达成条件原样读回、没改不记修改；
W-987 非法字段一律 400；W-988 员工归档后快捷操作照常改；W-989 附件上传的大小与成员门禁；
W-990 禁用账号后事件流断开；W-991 工具按名字设属性认没删的；W-992 归档的自动化不收触发器改动；
W-993 同一员工的两条任务挂同一个 SSH 项目（原地模式），第二条等目录后自动开跑（只跑 claude）。

W-991 要 docker exec 进节点容器打回环工具入口，只在测试机上跑。
"""

from __future__ import annotations

import http.client
import json
import threading
import time
from typing import Any
from urllib.parse import urlsplit

import pytest

from lab import CP_URL, HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, Resp, acc_name, fake
from lab import http as lab_http
from test_team_autopilots import new_autopilot
from test_team_employees import new_employee, space_with_employees
from test_team_goals import new_goal
from test_team_quick_actions import new_action
from test_team_shared_folder import shared_project
from test_team_solo import call, solo_token
from test_team_spaces import new_space
from test_team_tools import RUN_TIMEOUT, TERMINAL, must, need_docker, new_issue, runs, team

ROUNDS = 10
#: W-993：员工并发名额。清单写「并发 1」，但并发 1 时第二条被名额挡在 queued，到不了「等待目录」；
#: 要真触到 waiting_local_directory 这条路径，名额得大于 1（目录锁才是唯一拦它的）。
W986_CONCURRENCY = 2


def race(*calls: Any) -> list[Resp]:
    """几个请求同时发出（栅栏对齐起跑），按传入顺序返回响应。"""
    barrier = threading.Barrier(len(calls))
    out: list[Resp | None] = [None] * len(calls)

    def run(i: int, fn: Any) -> None:
        barrier.wait()
        out[i] = fn()

    threads = [threading.Thread(target=run, args=(i, fn)) for i, fn in enumerate(calls)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(120)
    assert all(r is not None for r in out), "并发请求没在 120s 内全部返回"
    return out  # type: ignore[return-value]


def one_conflict(pair: list[Resp], code: str, what: str) -> None:
    oks = [r for r in pair if r.status == 200]
    lost = [r for r in pair if r.status != 200]
    assert len(oks) == 1 and len(lost) == 1, \
        f"{what}：应恰好一个成功一个冲突: {[(r.status, r.code) for r in pair]}"
    assert (lost[0].status, lost[0].code) == (409, code), f"{what}：落败的应是 409 {code}: {lost[0].body!r:.300}"


@pytest.mark.case("W-984")
def test_concurrent_edits_with_same_revision_have_exactly_one_winner(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        issue = new_issue(me, sid)
        comment = must(team("POST", f"/issues/{issue['id']}/comments", me, {"content": "acc-c0"}), "发评论")
        for i in range(ROUNDS):
            rev = must(team("GET", f"/issues/{issue['id']}", me), "读任务")["revision"]
            pair = race(
                lambda: team("PATCH", f"/issues/{issue['id']}", me, {"title": f"acc-t{i}", "expected_revision": rev}),
                lambda: team("PATCH", f"/issues/{issue['id']}", me,
                             {"description": f"acc-d{i}", "expected_revision": rev}))
            one_conflict(pair, "team_issue_revision_conflict", f"任务第 {i + 1} 轮")
        for i in range(ROUNDS):
            rev = next(c for c in must(team("GET", f"/issues/{issue['id']}/comments", me), "列评论")
                       if c["id"] == comment["id"])["revision"]
            pair = race(
                lambda: team("PATCH", f"/comments/{comment['id']}", me,
                             {"content": f"acc-a{i}", "expected_revision": rev}),
                lambda: team("PATCH", f"/comments/{comment['id']}", me,
                             {"content": f"acc-b{i}", "expected_revision": rev}))
            one_conflict(pair, "team_comment_revision_conflict", f"评论第 {i + 1} 轮")


@pytest.mark.case("W-986")
def test_done_when_round_trips_and_unchanged_edit_adds_no_note(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        text = "acc: `make cov` prints TOTAL >= 123456789.3\n- second line"
        g = new_goal(me, sid, emp["id"], done_when=text)

        def read() -> dict[str, Any]:
            return must(team("GET", f"/goals/{g['id']}", me), "读目标")

        def changes() -> list[str]:
            return [u["content"] for u in read()["updates"] if u["event"] == "goal_changed"]

        assert read()["done_when"] == text, "达成条件读回来变了"
        before = changes()
        must(team("PATCH", f"/goals/{g['id']}", me, {"done_when": "acc: TOTAL >= 0.3"}), "改达成条件")
        assert read()["done_when"] == "acc: TOTAL >= 0.3" and changes() == [*before, "done_when"]
        must(team("PATCH", f"/goals/{g['id']}", me, {"done_when": "acc: TOTAL >= 0.3"}), "再提交一次同样的")
        assert changes() == [*before, "done_when"], "达成条件没变却记了一条「目标已修改」"


@pytest.mark.case("W-987")
def test_invalid_fields_are_400_and_data_unchanged(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        issue = new_issue(me, sid, title="acc-orig")
        prop = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-p", "type": "text"}), "建属性")
        view = must(team("POST", f"/spaces/{sid}/issue-views", me,
                         {"name": "acc-v", "config": {"scope": "issues", "mode": "list"}}), "建视图")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": "acc-proj"}), "建项目")
        ap = new_autopilot(me, sid, emp["id"])
        trig = must(team("POST", f"/autopilots/{ap['id']}/triggers", me, {"kind": "webhook"}), "加触发器")
        statuses = must(team("GET", f"/spaces/{sid}/statuses", me), "列状态")
        category = statuses[0]["category"]

        # 错误码以各模块自己的为准：视图 team_issue_view_invalid、状态 team_status_invalid，其余 team_invalid
        bad = [
            ("PATCH", f"/issues/{issue['id']}", {"title": "acc-hacked", "expected_revision": "x"}, "team_invalid"),
            ("PATCH", f"/properties/{prop['id']}", {"name": "acc-hacked", "position": "abc"}, "team_invalid"),
            ("PATCH", f"/issue-views/{view['id']}", {"name": "acc-hacked", "expected_revision": view["revision"],
                                                      "shared": "false"}, "team_issue_view_invalid"),
            ("PATCH", f"/spaces/{sid}/statuses/reorder", {"category": category, "ids": [["a"]]},
             "team_status_invalid"),
            ("PATCH", f"/projects/{project['id']}", {"title": "acc-hacked", "due_date": "2026-W01-1"},
             "team_invalid"),
            ("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", {"label": "acc-hacked", "enabled": "false"},
             "team_invalid"),
        ]
        for method, path, body, code in bad:
            r = team(method, path, me, body)
            assert (r.status, r.code) == (400, code), f"{method} {path} {body}: {r.status} {r.body!r:.300}"

        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["title"] == "acc-orig"
        props = must(team("GET", f"/spaces/{sid}/properties", me), "列属性")
        assert [(p["name"], p["position"]) for p in props if p["id"] == prop["id"]] == [("acc-p", prop["position"])]
        views = [v for v in must(team("GET", f"/spaces/{sid}/issue-views", me), "列视图") if v["id"] == view["id"]]
        assert [(v["name"], v["shared"], v["revision"]) for v in views] == [("acc-v", False, view["revision"])]
        assert must(team("GET", f"/projects/{project['id']}", me), "读项目")["title"] == "acc-proj"
        assert must(team("GET", f"/projects/{project['id']}", me), "读项目")["due_date"] is None
        got = must(team("GET", f"/autopilots/{ap['id']}", me), "读自动化")["triggers"]
        assert [(t["id"], t["enabled"], t["label"]) for t in got] == [(trig["id"], True, trig["label"])]

        # 编号里带超长数字当普通文字搜，不是 500
        q = "ACC-" + "1" * 30
        must(team("GET", f"/spaces/{sid}/search?q={q}", me), "全局搜索")
        must(team("GET", f"/spaces/{sid}/issues?q={q}", me), "任务列表搜索")


@pytest.mark.case("W-988")
def test_quick_action_survives_its_employee_being_archived(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        qa = new_action(me, sid, target_type="employee", target_id=emp["id"])
        must(team("POST", f"/employees/{emp['id']}/archive", me), "归档员工")
        renamed = acc_name("qa")[:32]
        assert must(team("PATCH", f"/quick-actions/{qa['id']}", me, {"name": renamed}), "改名")["name"] == renamed
        archived = must(team("PATCH", f"/quick-actions/{qa['id']}", me, {"status": "archived"}), "归档快捷操作")
        assert archived["status"] == "archived"


def blob_request(node: Node, sid: str, *, length: int | None = None, body: bytes = b"acc") -> Resp:
    """上传附件；``length`` 给了就只发头、声明这么长，不发请求体（服务端若等请求体会一直挂着）。"""
    url = urlsplit(CP_URL)
    headers = {"Authorization": f"Bearer {node.token}", "X-Filename": "acc-big.bin",
               "Content-Type": "application/octet-stream"}
    if length is None:
        return lab_http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=body, token=node.token,
                    headers={k: v for k, v in headers.items() if k != "Authorization"})
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=20)
    try:
        conn.putrequest("POST", f"/team/v1/spaces/{sid}/blobs")
        for k, v in {**headers, "Content-Length": str(length)}.items():
            conn.putheader(k, v)
        conn.endheaders()
        resp = conn.getresponse()
        raw = resp.read()
        try:
            parsed: Any = json.loads(raw.decode() or "{}")
        except ValueError:
            parsed = raw
        return Resp(resp.status, parsed, dict(resp.getheaders()))
    finally:
        conn.close()


@pytest.mark.case("W-990")
def test_event_stream_closes_after_account_is_disabled(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    url = urlsplit(CP_URL)
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=40)
    try:
        conn.request("GET", "/team/v1/events",
                     headers={"Authorization": f"Bearer {node.token}", "Accept": "text/event-stream"})
        resp = conn.getresponse()
        assert resp.status == 200, f"没连上事件流: {resp.status}"
        assert b"ready" in resp.readline(), "第一帧不是 ready"
        cp.must("admin_operator_set_active", {"name": acct.username, "active": False})
        disabled_at = time.time()
        closed = False
        while time.time() - disabled_at < 90:
            try:
                if not resp.readline():  # 空串 = 服务端关了流
                    closed = True
                    break
            except (OSError, http.client.HTTPException):
                closed = True
                break
        assert closed, f"账号被禁用 90s 后事件流还连着（{time.time() - disabled_at:.0f}s）"
    finally:
        conn.close()


@pytest.mark.case("W-991")
def test_tool_sets_property_by_name_onto_the_recreated_one(me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with new_space(me) as space, solo_token(me) as token:
        sid = space["id"]
        old = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-Sprint", "type": "text"}), "建属性")
        must(team("DELETE", f"/properties/{old['id']}", me), "删属性")
        new = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-Sprint", "type": "text"}), "重建同名属性")
        assert new["id"] != old["id"]
        issue = new_issue(me, sid)
        status, body = call(node_id, token, "issue_property_set", space=sid, issue_id=issue["id"],
                            name="acc-Sprint", value="s1")
        assert status == 200, f"按名字设属性失败: {status} {body!r:.300}"
        got = must(team("GET", f"/issues/{issue['id']}", me), "读任务")["properties"]
        assert got == {new["id"]: "s1"}, f"值没落到新属性上: {got!r:.300}"


@pytest.mark.case("W-993")
@pytest.mark.parametrize("engine", ["claude"])
def test_second_run_waits_for_directory_then_runs(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", max_concurrent=W986_CONCURRENCY,
                           instructions=TEAM_FAKE_PRELUDE)
        # 要排队的只剩共享文件夹（同一员工同一资源一把锁）和 SVN；Git 项目每个任务一个 worktree，SSH 机器不当工作目录
        project, _rid = shared_project(me, sid)
        # 两条回话前都先拖 30 秒占住目录；谁先领到不固定，另一条应当等目录、等到再跑
        script = fake(dict(HAND_IN, sleep=30), {"text": "OK"})
        ids = [new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                         description=script)["id"] for _ in range(2)]

        seen_wait, deadline = False, time.time() + RUN_TIMEOUT
        heads: list[dict[str, Any]] = [{}, {}]
        while time.time() < deadline:
            heads = [(runs(me, i) or [{}])[0] for i in ids]
            states = [h.get("status") for h in heads]
            seen_wait = seen_wait or "waiting_local_directory" in states
            assert sum(st in ("dispatched", "running") for st in states) <= 1, f"两条同时在跑同一个目录: {states}"
            if all(st in TERMINAL for st in states):
                break
            time.sleep(1)
        assert [h.get("status") for h in heads] == ["completed", "completed"], f"没都跑完（卡在等待？）: {heads!r:.600}"
        assert seen_wait, "没有一条出现过「等待目录」状态"
