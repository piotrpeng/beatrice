"""节点放行闸：按节点报上来的可用内存放新运行，刚开跑的先预留；排队的按团队空间轮流领。"""

from __future__ import annotations

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after
from team_harness import TeamHarness
from test_team_runs import setup

GIB = 1024**3


def resources(available_gib: float, *, total_gib: float = 16, psi: float | None = 0.0, age: float = 0.0) -> dict:
    return {"mem_total": int(total_gib * GIB), "mem_available": int(available_gib * GIB), "psi_memory_full_avg10": psi,
            "age_sec": age}


def poll(h: TeamHarness, res: dict | None, running: list[str] = ()) -> list[str]:
    r = h.client.post("/team/node/v1/poll", json={"resources": res, "runs": [{"run_id": i, "status": "running"} for i in running],
                                                  "wait_sec": 0}, headers=h.default_node["headers"])
    assert r.status_code == 200, r.text
    return [c["run"]["run_id"] for c in r.json()["result"]["commands"] if c["type"] == "run"]


def add_issue(h: TeamHarness, space: str, number: int, assignee: str) -> str:
    iid = f"{space}-is{number}"
    with h.ctx.session() as s:
        s.add(tm.TeamIssue(id=iid, space_id=space, number=number, title="T", status="todo", priority="none",
                           creator_type="member", creator_id="x", properties_json={}, last_activity_at=iso(),
                           created_at=iso(), updated_at=iso(), assignee_type="employee", assignee_id=assignee))
    return iid


def queue(h: TeamHarness, x, n: int, *, space: str = "tsp", emp: str | None = None, start: int = 10) -> list[str]:
    emp = emp or x.emp
    out = []
    for i in range(n):
        iid = add_issue(h, space, start + i, emp)
        with h.ctx.session() as s:
            out.append(x.runs.enqueue(s, employee_id=emp, trigger_source="assign", issue_id=iid)["run_id"])
    return out


def harness():
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).max_concurrent = 50
    return h, x


def statuses(h: TeamHarness, ids: list[str]) -> list[tuple[str, str | None]]:
    with h.ctx.session() as s:
        return [(s.get(tm.TeamRun, i).status, s.get(tm.TeamRun, i).wait_reason) for i in ids]


def test_admits_only_what_free_memory_covers_and_marks_the_rest_busy() -> None:
    h, x = harness()
    ids = queue(h, x, 8)
    # 16G 机器可用 10G：留 20% 底线 3.2G，每条预留 1.6G → 放 4 条
    claimed = poll(h, resources(10))
    assert len(claimed) == 4
    rest = [i for i in ids if i not in claimed]
    assert statuses(h, rest) == [("queued", "node_busy")] * 4
    with h.ctx.session() as s:
        issue = s.get(tm.TeamRun, rest[0]).issue_id
    r = h.client.get(f"/team/v1/issues/{issue}/runs", headers=x.alice["headers"])
    assert r.status_code == 200 and r.json()["result"][0]["wait_reason"] == "node_busy"


def test_just_started_runs_hold_their_reservation_until_memory_shows_up() -> None:
    h, x = harness()
    ids = queue(h, x, 8)
    first = poll(h, resources(10))
    # 刚开跑的 4 条内存还没涨上来，可用内存看着没变也不能再放
    assert poll(h, resources(10), running=first) == []
    with h.ctx.session() as s:
        for i in first:
            s.get(tm.TeamRun, i).dispatched_at = iso_after(-60)
    # 预留过期：这时的可用内存已经算上了它们的真实占用
    second = poll(h, resources(10), running=first)
    assert len(second) == 4 and set(second) == set(ids) - set(first)
    assert statuses(h, second) == [("dispatched", None)] * 4


def test_runs_started_after_a_stale_sample_stay_reserved() -> None:
    h, x = harness()
    queue(h, x, 8)
    first = poll(h, resources(10))
    with h.ctx.session() as s:
        for i in first:
            s.get(tm.TeamRun, i).dispatched_at = iso_after(-50)
    # 节点报的还是 70 秒前采的数：那 4 条是采样之后才开跑的，内存没算进去，照样占着预留
    assert poll(h, resources(10, age=70), running=first) == []
    # 新采的数已经算上了它们
    assert len(poll(h, resources(10, age=0), running=first)) == 4


def test_memory_stall_stops_admission_but_an_idle_node_still_gets_one() -> None:
    h, x = harness()
    queue(h, x, 3)
    # 节点上什么都没跑：内存再紧也放一条，免得小机器永远起不来
    first = poll(h, resources(1, psi=30.0))
    assert len(first) == 1
    # 有在跑的、内存 PSI 高：一条都不放，哪怕可用内存看着还够
    with h.ctx.session() as s:
        s.get(tm.TeamRun, first[0]).dispatched_at = iso_after(-60)
    assert poll(h, resources(12, psi=30.0), running=first) == []


def test_small_container_scales_reservation_with_its_size() -> None:
    h, x = harness()
    queue(h, x, 8)
    # lab 的 4G 节点容器可用 3G：底线 0.8G、每条预留 0.4G → 5 条
    assert len(poll(h, resources(3, total_gib=4))) == 5


def test_unreadable_resources_do_not_gate() -> None:
    h, x = harness()
    queue(h, x, 8)
    assert len(poll(h, None)) == 8


def test_poll_without_resources_is_rejected() -> None:
    h, _ = harness()
    r = h.client.post("/team/node/v1/poll", json={"runs": [], "wait_sec": 0}, headers=h.default_node["headers"])
    assert r.status_code == 400 and "team_poll_resources_missing" in r.text


def spaces(h: TeamHarness, ids: list[str]) -> set[str]:
    with h.ctx.session() as s:
        return {s.get(tm.TeamRun, i).space_id for i in ids}


def add_space(h: TeamHarness, x) -> str:
    emp = h.store.create_user(username="emp-b", password="x", kind="ai")
    h.store.assign_user(emp["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamSpace(id="tsp2", name="S2", slug="s2", issue_prefix="B", settings_json={}, created_by=x.bob["id"],
                           created_at=iso(), updated_at=iso()))
        s.add(tm.TeamEmployee(user_id=emp["id"], space_id="tsp2", owner_id=x.bob["id"], name="Bea", engine="codex",
                              model="m", access="space", max_concurrent=50, starters_json=[], access_members_json=[],
                              custom_env_json={}, mcp_config_json={}, created_at=iso(), updated_at=iso()))
    return emp["id"]


def test_waiting_spaces_take_turns_and_fewer_running_goes_first() -> None:
    h, x = harness()
    other = add_space(h, x)
    flood = queue(h, x, 6)  # 一个空间先派了一堆
    later = queue(h, x, 2, space="tsp2", emp=other)
    # 只放得下 2 条：两个空间各一条，不是先来的那个空间全拿
    first = poll(h, resources(6.5))
    assert spaces(h, first) == {"tsp", "tsp2"}
    with h.ctx.session() as s:
        for i in first:
            s.get(tm.TeamRun, i).dispatched_at = iso_after(-60)
    # 再放 2 条：两边各在跑 1 条，tsp2 只剩 1 条排队 → 各一条
    second = poll(h, resources(6.5), running=first)
    assert spaces(h, second) == {"tsp", "tsp2"}
    assert set(first + second) & set(later) == set(later)
    assert len(set(first + second) & set(flood)) == 2


def test_run_under_paused_goal_waits_with_goal_paused_until_resumed() -> None:
    h, x = harness()
    with h.ctx.session() as s:
        s.add(tm.TeamGoal(id="tg1", space_id="tsp", title="G", owner_type="employee", owner_id=x.emp,
                          proposer_id="x", created_by_id="x", paused_at=iso(), created_at=iso(), updated_at=iso()))
    iid = add_issue(h, "tsp", 10, x.emp)
    with h.ctx.session() as s:
        s.get(tm.TeamIssue, iid).goal_id = "tg1"
        rid = x.runs.enqueue(s, employee_id=x.emp, trigger_source="assign", issue_id=iid)["run_id"]
    assert poll(h, None) == []
    assert statuses(h, [rid]) == [("queued", "goal_paused")]
    r = h.client.get(f"/team/v1/issues/{iid}/runs", headers=x.alice["headers"])
    assert r.status_code == 200 and r.json()["result"][0]["wait_reason"] == "goal_paused"
    with h.ctx.session() as s:
        s.get(tm.TeamGoal, "tg1").paused_at = None
    assert poll(h, None) == [rid]
    assert statuses(h, [rid]) == [("dispatched", None)]


def test_stale_wait_reason_is_cleared_when_the_run_waits_for_something_else() -> None:
    h, x = harness()
    a, b = queue(h, x, 2)
    with h.ctx.session() as s:
        s.get(tm.TeamRun, b).wait_reason = "goal_paused"
        s.get(tm.TeamRun, b).issue_id = s.get(tm.TeamRun, a).issue_id
    # 同一任务上已有一条在跑：b 还在排队，但不再是因为目标暂停
    assert poll(h, None) == [a]
    assert statuses(h, [b]) == [("queued", None)]


def test_queue_explains_employee_capacity_separately_from_node_capacity() -> None:
    h, x = harness()
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).max_concurrent = 1
    a, b = queue(h, x, 2)
    assert poll(h, None) == [a]
    assert statuses(h, [b]) == [("queued", "employee_busy")]
