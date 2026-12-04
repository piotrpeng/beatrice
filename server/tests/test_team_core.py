"""Team 地基：鉴权、事件推送、blob、数字员工不能登录。"""

from __future__ import annotations

from awb_cp.team import models as tm
from awb_cp.team import core
from awb_cp.team.core import JobRunner, after_commit, publish, wake_job
from team_harness import TeamHarness


def _space(h: TeamHarness, owner: dict) -> str:
    with h.ctx.session() as session:
        session.add(tm.TeamSpace(id="tsp_1", name="S", slug="s", issue_prefix="S", settings_json={},
                                 created_by=owner["id"], created_at="t", updated_at="t"))
        session.add(tm.TeamMember(space_id="tsp_1", user_id=owner["id"], role="owner", created_at="t"))
    return "tsp_1"


def test_pushed_events_filter_by_membership_and_personal() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    space = _space(h, alice)
    with h.ctx.session() as session:
        publish(session, "issue:created", {"n": 1}, space_id=space)
        publish(session, "inbox:new", {"n": 2}, space_id=space, user_id=bob["id"])
    assert [e["type"] for e in h.events_for(alice)] == ["issue:created"]
    assert [e["type"] for e in h.events_for(bob)] == ["inbox:new"]


def test_events_stream_auth_required_and_ai_user_rejected() -> None:
    h = TeamHarness()
    assert h.client.get("/team/v1/events").status_code == 401
    ai = h.store.create_user(username="emp", password="x", kind="ai")
    h.store.assign_user(ai["id"], h.default_node["id"])
    r = h.client.get("/team/v1/events", headers={"Authorization": f"Bearer {h.token_for(ai['id'])}"})
    assert r.status_code == 401
    assert h.store.authenticate_user("emp", "x") is None


def test_blob_roundtrip_member_only() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    space = _space(h, alice)
    r = h.client.post(f"/team/v1/spaces/{space}/blobs", content=b"hello",
                      headers={**alice["headers"], "X-Filename": "a%20b.txt", "Content-Type": "text/plain"})
    blob = r.json()["result"]
    assert blob["filename"] == "a b.txt" and blob["size_bytes"] == 5
    assert h.client.get(f"/team/v1/blobs/{blob['id']}", headers=alice["headers"]).content == b"hello"
    assert h.client.get(f"/team/v1/blobs/{blob['id']}", headers=bob["headers"]).status_code == 404
    node = h.default_node
    assert h.client.get(f"/team/node/v1/blobs/{blob['id']}", headers=node["headers"]).content == b"hello"


def test_after_commit_waits_for_the_root_commit_not_a_savepoint() -> None:
    """保存点释放也发 after_commit：那时别的连接还读不到这笔写入（下一句预测、渠道回文件曾因此读不到回复）。
    只在根事务提交后跑一次；根事务回滚就不跑。"""
    h = TeamHarness()
    calls: list[str] = []
    with h.ctx.session() as session:
        after_commit(session, lambda: calls.append("fired"))
        with session.begin_nested():
            session.add(tm.TeamSpace(id="tsp_x", name="S", slug="sx", issue_prefix="SX", settings_json={},
                                     created_by="u", created_at="t", updated_at="t"))
        assert calls == [], "保存点一释放就跑了"
    assert calls == ["fired"]

    calls.clear()
    try:
        with h.ctx.session() as session:
            after_commit(session, lambda: calls.append("fired"))
            with session.begin_nested():
                pass
            raise RuntimeError("roll back")
    except RuntimeError:
        pass
    assert calls == [], "根事务回滚了还跑"


def test_deadline_job_recomputes_after_commit_and_ignores_rolled_back_keys(monkeypatch) -> None:
    h = TeamHarness()
    now = 1.0
    monkeypatch.setattr(core.time, "monotonic", lambda: now)
    calls = []

    def run():
        keys = h.ctx.jobs.take_keys("deadline-test")
        calls.append(keys)
        return 4 if keys else None

    h.ctx.jobs = JobRunner()
    h.ctx.jobs.add_deadline("deadline-test", run)
    h.ctx.jobs.run_due()
    with h.ctx.session() as session:
        with session.begin_nested() as rolled_back:
            wake_job(session, "deadline-test", key="discarded")
            rolled_back.rollback()
        with session.begin_nested():
            wake_job(session, "deadline-test", key="persisted")
        h.ctx.jobs.run_due()
        assert calls == [set()]
    h.ctx.jobs.run_due()
    assert calls == [set(), {"persisted"}]
    now += 3
    h.ctx.jobs.run_due()
    assert len(calls) == 2
    now += 1
    h.ctx.jobs.run_due()
    assert calls == [set(), {"persisted"}, set()]
    h.ctx.jobs.run_due()
    assert len(calls) == 3
    h.close()
