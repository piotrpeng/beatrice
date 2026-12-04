"""C-26：组长权限与真实节点额度账本的接线。"""
from datetime import datetime
from zoneinfo import ZoneInfo
import pytest
from lab import CP_URL, Cp, http


@pytest.mark.case("C-26")
def test_node_leader_report(cp: Cp, tmp_account):
    leader, member = tmp_account(), tmp_account()
    login, ordinary = leader.login(), member.login()
    home = leader.node_id
    avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
    profile = http("PATCH", f"{CP_URL}/team/v1/me/profile", token=ordinary.token, json_body={"avatar": avatar})
    assert profile.ok, profile.body
    before = cp.must("admin_node_usage_leader_get", {"node_id": home})["leader_id"]
    def request(node, view):
        return http("POST", f"{CP_URL}/me/node-usage", token=node.token, json_body=view)
    try:
        cp.must("admin_node_usage_leader_set", {"node_id": home, "user_id": leader.user_id})
        assert http("GET", f"{CP_URL}/me/node-usage/access", token=login.token).result["allowed"]
        assert request(ordinary, {"view": "quota"}).status == 403
        result = request(login, {"view": "quota"})
        assert result.ok, result.body
        rows = {r["user_id"]: r for r in result.result["members"]}
        expected = next(r for r in cp.must("admin_token_quota_list")["operators"] if r["user_id"] == member.user_id)
        assert rows[member.user_id]["available"]
        for key in ("token_quota_limit", "token_quota_used"):
            assert rows[member.user_id][key] == expected[key]
        day = datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
        report = request(login, {"view": "history", "start_date": day, "end_date": day})
        assert report.ok, report.body
        assert report.result["node"]["id"] == home
        assert isinstance(report.result["members"], list)
        assert "current" not in report.result
        assert "tasks" not in report.result
        assert isinstance(report.result["daily_by_engine_model"], list)
        assert report.result["avatars"][member.user_id] == avatar
        cp.must("admin_node_usage_leader_set", {"node_id": home, "user_id": None})
        assert request(login, {"view": "quota"}).status == 403
    finally:
        cp.must("admin_node_usage_leader_set", {"node_id": home, "user_id": before})
