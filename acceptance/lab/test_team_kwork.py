"""Team · 内置团队助手 Amadeus（ADR-0024 第 41 条）：W-996、W-997、W-999。只经控制面 /team/v1 对外接口。

Amadeus 不能经接口删，收尾跟别的数字员工一样：删团队空间，再删它的 AI 账号和节点数据（space_with_employees 负责）。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_chat import new_chat, send, wait_reply
from test_team_employees import add_member, lab_model, must, space_with_employees, team
from test_team_tools import ENGINES, RUN_TIMEOUT


def enable(node: Node, sid: str, **body: Any) -> Any:
    return team("POST", f"/spaces/{sid}/employees/kwork", node, {"engine": "claude", "language": "zh", **body})


@pytest.mark.case("W-996")
def test_enable_is_one_per_space_and_cannot_be_deleted(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        bea = must(enable(me, sid), "启用 Amadeus")
        made.append(bea)
        assert bea["created"] is True and bea["system_key"] == "kwork" and bea["name"] == "Amadeus", bea
        assert bea["owner_id"] == me.login["user"]["id"] and bea["access"] == "space", bea
        assert bea["avatar"].startswith("data:image/") and bea["model"], "没带头像，或没取到默认模型"

        again = must(enable(member, sid, engine="codex"), "成员再启用一次")
        assert again["id"] == bea["id"] and again["created"] is False, "一个空间只该有一个 Amadeus"
        listed = [e for e in must(team("GET", f"/spaces/{sid}/employees", member), "列数字员工")
                  if e.get("system_key") == "kwork"]
        assert [e["id"] for e in listed] == [bea["id"]] and listed[0]["can_invoke"] is True, listed

        r = team("DELETE", f"/employees/{bea['id']}", me)
        assert (r.status, r.code) == (409, "team_employee_builtin"), r.body
        r = enable(me, sid, language="fr")
        assert (r.status, r.code) == (400, "team_employee_language_invalid"), r.body


@pytest.mark.case("W-997")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_member_asks_kwork_to_create_an_issue(cp: Cp, me: Node, tmp_account, engine: str) -> None:
    acct = tmp_account()
    member = acct.login()
    title = acc_name("bea-issue")
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        bea = must(enable(me, sid, engine=engine, model=lab_model(me, sid, engine), effort=""), "启用 Amadeus")
        made.append(bea)
        cid = new_chat(member, sid, bea)["id"]
        send(member, cid, f"请在这个团队空间新建一个任务，标题就是「{title}」，不用分配给任何人。建好后只回复任务编号。")
        reply = wait_reply(member, cid, 1)
        assert not reply["failure_reason"], reply
        deadline, found = time.time() + RUN_TIMEOUT, []
        while time.time() < deadline and not found:
            found = [i for i in must(team("GET", f"/spaces/{sid}/issues?q={title}", member), "搜任务")["issues"]
                     if i["title"] == title]
            time.sleep(0 if found else 3)
        assert len(found) == 1, f"Amadeus 没建出任务：{reply['content']!r:.300}"
        assert (found[0]["creator_type"], found[0]["creator_id"]) == ("employee", bea["id"]), found[0]


@pytest.mark.case("W-999")
def test_kwork_cannot_be_archived_and_survives_its_owner_leaving(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        bea = must(enable(member, sid), "临时号启用 Amadeus")
        made.append(bea)
        assert bea["owner_id"] == acct.user_id, bea

        r = team("POST", f"/employees/{bea['id']}/archive", member)
        assert (r.status, r.code) == (409, "team_employee_builtin"), r.body

        must(team("DELETE", f"/spaces/{sid}/members/{acct.user_id}", me), "移出临时号")
        after = must(team("GET", f"/employees/{bea['id']}", me), "读 Amadeus")
        assert after["archived_at"] is None and after["owner_id"] == acct.user_id, after
        listed = [e["id"] for e in must(team("GET", f"/spaces/{sid}/employees", me), "列数字员工")]
        assert bea["id"] in listed, "所有者离开后 Amadeus 不该从员工列表里消失"
