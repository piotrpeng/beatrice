"""Team · 续接会话与引擎切换：W-902（[双]：Claude→Codex、Codex→Claude 各跑）、W-904（任务换项目，[双]）、
W-981（Codex 账号换过 uid 后守护进程照常起来）。

只经控制面 /team/v1 建团队空间、数字员工、任务、评论，等数字员工在节点上真跑完再读回结果。
W-903（续接号失效自动新开）造不出稳定的失效场景，不写端到端，见用例清单。
"""

from __future__ import annotations

import pytest

from lab import Cp, Node, acc_name, fake
from test_team_employees import lab_model
from test_team_project_runs import git_daemon
from test_team_tools import (ENGINES, RUN_TIMEOUT, by_employee, comments, must, need_docker, new_issue, on_node, runs,
                             team, team_space, wait_run)


@pytest.mark.case("W-902")
@pytest.mark.parametrize("first,second", [("claude", "codex"), ("codex", "claude")])
def test_run_after_engine_switch_starts_a_fresh_session(cp: Cp, me: Node, first: str, second: str) -> None:
    secret = acc_name("w902")
    with team_space(cp, me, first) as (sid, emp):
        issue = new_issue(me, sid)
        mention = f"[@{emp['name']}](mention://employee/{emp['id']})"
        must(team("POST", f"/issues/{issue['id']}/comments", me, {"content": f"{mention} {fake({'text': 'OK'})}"}),
             "发第一条评论")
        run1 = wait_run(me, issue["id"], timeout=RUN_TIMEOUT)
        assert run1["status"] == "completed" and run1["engine"] == first, f"首次运行没成功: {run1!r:.400}"

        must(team("PATCH", f"/employees/{emp['id']}", me,
                  {"engine": second, "model": lab_model(me, sid, second)}), "换引擎")
        must(team("POST", f"/issues/{issue['id']}/comments", me,
                  {"content": f"{mention} {fake({'text': secret})}"}), "发评论")
        run2 = wait_run(me, issue["id"], after=1, timeout=RUN_TIMEOUT)
        assert run2["status"] == "completed", f"换引擎后的运行没成功: {run2!r:.400}"
        assert run2["engine"] == second, f"运行用的不是改后的引擎: {run2['engine']}"
        assert "No conversation found" not in (run2.get("error") or "")
        replies = [c for c in by_employee(me, issue["id"], emp) if secret in c["content"]]
        assert replies, f"没有它带暗号的回复: {comments(me, issue['id'])!r:.600}"


@pytest.mark.case("W-904")
@pytest.mark.parametrize("engine", ENGINES)
def test_run_after_moving_the_issue_into_a_project_continues_without_a_failed_run(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w904")
    with git_daemon() as (git_url, _bare), team_space(cp, me, engine) as (sid, emp):
        issue = new_issue(me, sid)
        mention = f"[@{emp['name']}](mention://employee/{emp['id']})"
        must(team("POST", f"/issues/{issue['id']}/comments", me, {"content": f"{mention} {fake({'text': 'OK'})}"}),
             "发第一条评论")
        run1 = wait_run(me, issue["id"], timeout=RUN_TIMEOUT)
        assert run1["status"] == "completed", f"首次运行没成功: {run1!r:.400}"

        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "git", "git_url": git_url, "ref": "main"}}), "挂 Git 资源")
        must(team("PATCH", f"/issues/{issue['id']}", me, {"project_id": project}), "把任务挪进项目")
        must(team("POST", f"/issues/{issue['id']}/comments", me,
                  {"content": f"{mention} {fake({'text': secret})}"}), "发评论")
        run2 = wait_run(me, issue["id"], after=1, timeout=RUN_TIMEOUT)
        assert run2["status"] == "completed", f"挪进项目后的运行没成功: {run2!r:.400}"
        all_runs = runs(me, issue["id"])
        assert len(all_runs) == 2 and not [r for r in all_runs if r["status"] == "failed" or r["attempt"] > 1], \
            f"出现了失败或重试的运行: {[(r['status'], r.get('failure_reason'), r['attempt']) for r in all_runs]}"
        replies = [c for c in by_employee(me, issue["id"], emp) if secret in c["content"]]
        assert replies, f"没有它带暗号的回复: {comments(me, issue['id'])!r:.600}"


@pytest.mark.case("W-981")
def test_codex_daemon_starts_after_the_account_uid_changed(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    secret = acc_name("w981")
    with team_space(cp, me, "codex") as (sid, emp):
        mention = f"[@{emp['name']}](mention://employee/{emp['id']})"
        first = new_issue(me, sid)
        must(team("POST", f"/issues/{first['id']}/comments", me, {"content": f"{mention} {fake({'text': 'OK'})}"}),
             "发第一条评论")
        run1 = wait_run(me, first["id"], timeout=RUN_TIMEOUT)
        assert run1["status"] == "completed", f"首次运行没成功: {run1!r:.400}"

        # 模拟账号换过 uid：它守护进程目录里的锁文件改归别的 uid，再停掉它的 Codex 守护进程
        uid = on_node(node_id, f"stat -c %u /data/operators/{emp['username']}")
        assert uid.isdigit(), uid
        moved = on_node(node_id, (
            f"n=0; for f in $(find /data/daemon-sockets -path '*/codex/*.lock' -uid {uid}); "
            "do chown 64999:64999 \"$f\" && n=$((n+1)); done; echo $n"))
        assert moved.isdigit() and int(moved) >= 1, f"没找到它的 Codex 锁文件: {moved}"
        on_node(node_id, f"pkill -u {uid} -f 'codex app-server'; sleep 2")

        second = new_issue(me, sid)
        must(team("POST", f"/issues/{second['id']}/comments", me,
                  {"content": f"{mention} {fake({'text': secret})}"}), "发第二条评论")
        run2 = wait_run(me, second["id"], timeout=RUN_TIMEOUT)
        assert run2["status"] == "completed", f"换过 uid 后的运行没成功: {run2!r:.600}"
        assert "os error 13" not in str(run2.get("error") or "")
        replies = [c for c in by_employee(me, second["id"], emp) if secret in c["content"]]
        assert replies, f"没有它带暗号的回复: {comments(me, second['id'])!r:.600}"
