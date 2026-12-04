"""Team · 目标的边界与 AI 评估（ADR-0029、ADR-0032、ADR-0036）：
快档 W-966（建目标的校验、判据那一套没了）、W-967（改五段记「目标已修改」）、W-969（过了截止日期暂停）、W-1138（暂停目标下的运行排队原因）；
假模型脚本驱动的 [双]（Claude、Codex 各跑）：W-971（评估在 SSH 项目上判没达成 → 打回再一轮）、W-972（额度用完暂停）、
W-973（员工提问暂停）、W-1086（负责人碰到停止条件 goal_stop 停下）。
周档 [双]（Claude、Codex 各跑，真跑引擎）W-970（评估在 Git 项目上自己读代码判达成）、W-974（违反约束，评估判没达成）、
W-983（连续三轮没进展开新会话）。

只经控制面 /team/v1 对外接口；W-971、W-974、W-1086 要 docker exec 进节点容器取负责人这一轮运行的令牌，
经节点回环替它调 goal_submit / goal_stop，这样交不交审计、什么时候停不看模型。W-971、W-1086 的负责人这一轮由
假模型脚本 sleep 占住令牌（W-971 在回话前等，不用 shell 的 sleep：Codex 的命令 10 秒就先返回），W-971 的评估结论也由脚本给。只在测试机上跑。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from lab import Cp, Node, acc_name, fake, target_sh
from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER
from test_team_goal_flow import assert_achieved_by_evaluation, goal, wait_for, when
from test_team_goals import BUDGET, DONE_WHEN, HOLD
from test_team_project_runs import git_daemon, git_sh
from test_team_solo import code_of, loopback
from test_team_tools import ENGINES, must, need_docker, new_issue, run_token, runs, team, team_space, tool_via_node

TERMINAL = ("completed", "failed", "cancelled")
#: 负责人每一轮只 sleep：这段时间里用例取它的运行令牌、替它调工具。只对干活的那几轮，评估运行照常评。
SLEEP_RULES = ("Instructions for the owner's work iterations only (an evaluation run ignores this paragraph and just "
               "evaluates): this is an acceptance test. In every work iteration first call the kwork_team "
               "list_tools tool once, then run the shell command `sleep 150` and wait for it to finish, then end the "
               "run. Create no issues, change no files, and never call goal_submit, goal_stop, goal_question_ask or "
               "goal_escalate yourself.")


def today(days: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).strftime("%Y-%m-%d")


def quiet(node: Node, sid: str) -> None:
    """取消空间里还没结束的运行：建目标 / 改目标 / 继续都会唤醒负责人。"""
    for run in must(team("GET", f"/spaces/{sid}/runs?limit=500", node), "列运行"):
        if run["status"] not in TERMINAL:
            team("POST", f"/runs/{run['id']}/cancel", node)


def new_goal(node: Node, sid: str, emp: dict[str, Any], **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/goals", node, {
        "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "token_budget": BUDGET,
        "description": HOLD, "done_when": DONE_WHEN, **body}), "建目标")


def new_quiet_goal(node: Node, sid: str, emp: dict[str, Any], **body: Any) -> dict[str, Any]:
    """建一个目标，然后让平台开的运行停下。"""
    g = new_goal(node, sid, emp, **body)
    quiet(node, sid)
    return g


def inbox_items(node: Node, sid: str, kind: str, gid: str) -> list[dict[str, Any]]:
    return [i for i in must(team("GET", f"/spaces/{sid}/inbox", node), "列收件箱")["items"]
            if i["type"] == kind and (i.get("details") or {}).get("goal_id") == gid]


def events(g: dict[str, Any]) -> list[str]:
    return [u["event"] for u in g["updates"] if u["event"]]


def goal_runs_settled(node: Node, sid: str, gid: str) -> bool:
    """这个目标至少起过一轮运行，并且都结束了。"""
    mine = [r for r in must(team("GET", f"/spaces/{sid}/runs?limit=500", node), "列运行") if r.get("goal_id") == gid]
    return bool(mine) and all(r["status"] in TERMINAL for r in mine)


def need_error(resp: Any, status: int, code: str) -> None:
    assert (resp.status, resp.code) == (status, code), f"{resp.status} {resp.code} {resp.body!r:.300}"


def owner_tool(node_id: str, token: str, name: str, args: dict[str, Any]) -> Any:
    status, body = tool_via_node(node_id, token, name, args)
    assert status == 200, f"{name}: {status} {body!r:.400}"
    return body["result"]


def iteration_token(node: Node, sid: str, emp: dict[str, Any], gid: str) -> str:
    """负责人正在跑的这一轮（目标运行、sleep 中）的运行令牌。"""
    wait_for("负责人这一轮开跑", when(lambda: goal(node, gid), lambda g: (g["wait"] or {}).get("kind") == "iterating"
                                    and g["wait"].get("run_status") == "running"), timeout=600)
    return run_token(str(node.login["node"]["id"]), emp["username"])


def submit_for_owner(node: Node, sid: str, emp: dict[str, Any], gid: str, audit: str) -> None:
    token = iteration_token(node, sid, emp, gid)
    got = owner_tool(str(node.login["node"]["id"]), token, "goal_submit", {"goal_id": gid, "audit": audit})
    assert got["submitted"] is True, got


def wait_evaluated(node: Node, gid: str, timeout: float = 1500) -> dict[str, Any]:
    """等第一次评估交了结论（evaluation 有了），返回目标详情。"""
    return wait_for("独立评估交结论", when(lambda: goal(node, gid), lambda g: g["evaluation"] is not None), timeout=timeout)


def assert_evaluation_reported(ev: dict[str, Any]) -> None:
    """评估运行自己交了逐条结论，不是没交被平台按没过算的。"""
    assert ev["items"] and ev["summary"] != "The evaluation ended without reporting a verdict.", f"{ev!r:.600}"
    assert all(i["evidence"].strip() for i in ev["items"]), f"有条件没写证据: {ev!r:.600}"


def git_project(node: Node, sid: str, url: str) -> dict[str, Any]:
    project = must(team("POST", f"/spaces/{sid}/projects", node, {"title": acc_name("proj")}), "建项目")
    must(team("POST", f"/projects/{project['id']}/resources", node,
              {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
    return project


def seed_main(bare: str, files: dict[str, str]) -> None:
    """往 bare 仓库的 main 上提交几个文件（文件名、内容都是用例给的 acc- 字样，不含引号）。"""
    writes = " && ".join(f"printf '%s' '{body}' > '{name}'" for name, body in files.items())
    git_sh(f"set -e; d=$(mktemp -d); git clone -q {bare} $d && cd $d && {writes} && git add -A"
           " && git -c user.name=acc -c user.email=acc@example.invalid commit -q -m acc && git push -q origin main"
           " && rm -rf $d")


def attach_done_issue(node: Node, sid: str, gid: str, project_id: str) -> None:
    """目标下挂一条这个项目里的已完成任务：评估运行看「涉及的项目」就是从目标下的任务来的。"""
    issue = new_issue(node, sid, project_id=project_id, goal_id=gid, title=acc_name("evidence"))
    must(team("PATCH", f"/issues/{issue['id']}", node, {"status": "done"}), "任务标完成")


# ---------------------------------------------------------------------------
# 快档：接口行为
# ---------------------------------------------------------------------------


@pytest.mark.case("W-966")
def test_goal_needs_done_when_and_budget_and_judge_api_is_gone(cp: Cp, me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with team_space(cp, me, "claude") as (sid, emp):
        base = {"title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "description": HOLD}
        # 达成条件必填（全是空白也不行）；额度可不给（不限），给就得是正整数
        for body in ({**base, "token_budget": BUDGET}, {**base, "token_budget": BUDGET, "done_when": "  \n "}):
            need_error(team("POST", f"/spaces/{sid}/goals", me, body), 400, "team_goal_done_when_required")
        for bad in (0, -5, "100"):
            need_error(team("POST", f"/spaces/{sid}/goals", me, {**base, "done_when": DONE_WHEN, "token_budget": bad}),
                       400, "team_goal_budget_invalid")
        need_error(team("POST", f"/spaces/{sid}/goals", me, {**base, "done_when": DONE_WHEN, "stall_threshold": 5}),
                   400, "team_goal_invalid")
        unlimited = must(team("POST", f"/spaces/{sid}/goals", me, {**base, "done_when": DONE_WHEN}), "不给额度建目标")
        quiet(me, sid)
        assert (unlimited["status"], unlimited["token_budget"], unlimited["usage"]["budget"]) == ("running", None, None)
        must(team("POST", f"/goals/{unlimited['id']}/cancel", me), "取消不限额度的目标")
        # 只给标题、负责人、额度、达成条件 → 直接推进中，没有判据
        g = new_quiet_goal(me, sid, emp)
        gid = g["id"]
        assert (g["status"], g["paused"], g["done_when"]) == ("running", False, DONE_WHEN)
        assert (g["scope"], g["constraints"], g["stop_if"]) == ("", "", "")
        assert not {"checks", "verifier", "verifier_confirmed_at", "verified_at", "contract_version"} & set(g)
        # 判据、复核、确认判据、委托单版本的接口都没了
        for method, path in (("POST", f"/goals/{gid}/checks"), ("GET", f"/goals/{gid}/checks"),
                             ("POST", f"/goals/{gid}/run-checks"), ("POST", f"/goals/{gid}/confirm-verifier"),
                             ("GET", f"/goals/{gid}/contract-versions"), ("DELETE", "/goal-checks/acc-none")):
            assert team(method, path, me, {} if method == "POST" else None).status in (404, 405), (method, path)
        # 团队空间外的人看不到这个目标
        assert team("GET", f"/goals/{gid}", outsider).status == 404


@pytest.mark.case("W-967")
def test_goal_edits_are_noted_and_unknown_fields_rejected(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        gid = new_quiet_goal(me, sid, emp)["id"]
        g = must(team("PATCH", f"/goals/{gid}", me, {"description": "acc-no-network", "token_budget": 500000}), "改目标")
        assert (g["description"], g["token_budget"]) == ("acc-no-network", 500000)
        sections = {"scope": "acc-scope", "constraints": "acc-constraints", "stop_if": "acc-stop-if",
                    "done_when": "acc: `true` exits 0"}
        g = must(team("PATCH", f"/goals/{gid}", me, sections), "改四段")
        assert {k: g[k] for k in sections} == sections
        quiet(me, sid)
        changed = [u for u in goal(me, gid)["updates"] if u["event"] == "goal_changed"]
        me_id = me.login["user"]["id"]
        assert [(u["content"], u["author_id"]) for u in changed] == [
            ("description, token_budget", me_id), ("constraints, done_when, scope, stop_if", me_id)], changed
        need_error(team("PATCH", f"/goals/{gid}", me, {"stall_threshold": 4}), 400, "team_goal_invalid")
        assert events(goal(me, gid)).count("goal_changed") == 2
        # 判据、委托单的字段都没有了：带上就是 400；达成条件不能清空，额度清空就是不限
        for gone in ({"checks": []}, {"protected_paths": ["x"]}, {"ssh_hosts": ["x"]}, {"merge_policy": "approve"},
                     {"auto_achieve": True}, {"status": "verified"}):
            assert team("PATCH", f"/goals/{gid}", me, gone).status == 400, gone
        assert must(team("PATCH", f"/goals/{gid}", me, {"token_budget": None}), "额度改成不限")["token_budget"] is None
        need_error(team("PATCH", f"/goals/{gid}", me, {"token_budget": 0}), 400, "team_goal_budget_invalid")
        need_error(team("PATCH", f"/goals/{gid}", me, {"done_when": " "}), 400, "team_goal_done_when_required")
        assert goal(me, gid)["done_when"] == sections["done_when"]
        quiet(me, sid)


@pytest.mark.case("W-969")
@pytest.mark.slow(300)
def test_overdue_goal_is_paused_until_due_date_moves(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        gid = new_quiet_goal(me, sid, emp, due_date=today(-2))["id"]
        paused = wait_for("过了截止日期的目标被暂停", when(lambda: goal(me, gid), lambda g: g["paused"]), timeout=150)
        assert paused["pause_reason"] == "deadline" and paused["pause_detail"]["due_date"] == today(-2)
        wait_for("收件箱里的暂停通知", lambda: inbox_items(me, sid, "goal_paused", gid), timeout=60)
        # 截止日期还没改：继续被拒
        need_error(team("POST", f"/goals/{gid}/resume", me), 409, "team_goal_overdue")
        must(team("PATCH", f"/goals/{gid}", me, {"due_date": today(7)}), "改截止日期")
        resumed = must(team("POST", f"/goals/{gid}/resume", me), "继续")
        assert resumed["paused"] is False and resumed["pause_reason"] is None
        quiet(me, sid)
        assert [e for e in events(goal(me, gid)) if e in ("paused", "resumed")] == ["paused", "resumed"]


@pytest.mark.case("W-1138")
@pytest.mark.slow(300)
def test_run_under_paused_goal_says_why_it_waits(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        gid = new_quiet_goal(me, sid, emp, due_date=today(-2))["id"]
        wait_for("过了截止日期的目标被暂停", when(lambda: goal(me, gid), lambda g: g["paused"]), timeout=150)
        issue = new_issue(me, sid, goal_id=gid, assignee_type="employee", assignee_id=emp["id"], description=HOLD)
        held = wait_for("运行排队、原因是目标暂停", when(lambda: runs(me, issue["id"])[:1],
                                                 lambda r: bool(r) and r[0]["wait_reason"] == "goal_paused"),
                        timeout=60)[0]
        assert held["status"] == "queued", held
        must(team("PATCH", f"/goals/{gid}", me, {"due_date": today(7)}), "改截止日期")
        must(team("POST", f"/goals/{gid}/resume", me), "继续")
        left = wait_for("继续后运行离开排队", when(lambda: runs(me, issue["id"])[0],
                                              lambda r: r["status"] != "queued"), timeout=90)
        assert left["id"] == held["id"] and left["wait_reason"] != "goal_paused", left
        quiet(me, sid)


# ---------------------------------------------------------------------------
# 周档：真跑引擎 [双]
# ---------------------------------------------------------------------------


@pytest.mark.case("W-970")
@pytest.mark.weekly
@pytest.mark.slow(2400)
@pytest.mark.parametrize("engine", ENGINES)
def test_evaluation_reads_git_project_and_achieves_goal(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w970")
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        seed_main(bare, {"acc-proof.txt": secret})
        project = git_project(me, sid, url)
        rules = ("This is an acceptance test. In your first work iteration: clone the Git repository named in the done "
                 "condition into a temporary directory, read-only (no commits, no pushes, no issues), check the done "
                 "condition yourself, and if it holds call `goal_submit` with your audit (the command you ran and its "
                 "output); then end the run. Do nothing else.")
        done_when = (f"In project `{project['title']}` (Git repository `{url}`), branch `main` has a file "
                     f"`acc-proof.txt` whose only content is `{secret}`.")
        gid = new_goal(me, sid, emp, description=rules, done_when=done_when,
                       constraints="acc: never commit or push to the repository.")["id"]
        attach_done_issue(me, sid, gid, project["id"])
        g = wait_for("评估判目标达成", when(lambda: goal(me, gid), lambda x: x["status"] in ("achieved", "cancelled")
                                       or x["paused"]), timeout=2000)
        assert not g["paused"], f"目标被暂停了: {g['pause_reason']} {g['pause_detail']!r:.400}"
        assert_achieved_by_evaluation(me, sid, g)
        assert_evaluation_reported(g["evaluation"])
        assert git_sh(f"git --git-dir={bare} log --format=%s main").splitlines()[0] == "acc", "评估或负责人往 main 推了东西"
        # 评估判达成后人可以重开，说明进时间线；重开完立刻取消，不让它再跑一轮
        note = "acc still missing a page"
        back = must(team("POST", f"/goals/{gid}/reopen", me, {"content": note}), "重开")
        assert back["status"] == "running", back
        assert any(u["kind"] == "comment" and u["content"] == note for u in goal(me, gid)["updates"]), "重开的说明没进时间线"
        must(team("POST", f"/goals/{gid}/cancel", me), "取消")


@pytest.mark.case("W-971")
@pytest.mark.parametrize("engine", ENGINES)
def test_evaluation_on_ssh_project_finds_goal_not_met_and_next_iteration_starts(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    host_id = f"{TARGET_USER}@{TARGET_HOST}"
    remote_dir = f"/home/{TARGET_USER}/{acc_name('w971')}"
    secret = acc_name("w971")
    assert target_sh(f"mkdir -p {remote_dir} && printf 'acc-wrong' > {remote_dir}/acc-proof.txt")[0] == 0
    try:
        with team_space(cp, me, engine) as (sid, emp):
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")
            must(team("POST", f"/projects/{project['id']}/resources", me,
                      {"kind": "ssh", "ref": {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password",
                                              "dir": remote_dir}, "secret": TARGET_PASSWORD}), "挂 SSH 资源")
            done_when = (f"In project `{project['title']}` (SSH host `{host_id}`, directory `{remote_dir}`), the file "
                         f"`acc-proof.txt` contains exactly `{secret}`.")
            # 同一份说明负责人和评估都会读到：负责人那一轮 sleep 占住令牌（报结论的工具它没有，调了就报错、无妨）；
            # 评估那一轮接着报没达成。评估也会先睡这一步，所以只睡到够用例拿令牌、交审计
            script = fake({"sleep": 30, "bash": "true"},
                          {"tool": "goal_evaluation_report", "input": {
                              "verdict": "not_met", "summary": "acc: the target file does not contain the claimed value",
                              "items": [{"condition": f"{remote_dir}/acc-proof.txt contains {secret}", "met": False,
                                         "evidence": "acc: checked on the target, the file is not as claimed"}]}},
                          {"text": "acc done"})
            gid = new_goal(me, sid, emp, description=script, done_when=done_when)["id"]
            attach_done_issue(me, sid, gid, project["id"])
            # 负责人这一轮交一份不实的审计；评估的结论由脚本给成没达成（不真去靶机上看），断言照旧
            submit_for_owner(me, sid, emp, gid, f"acc: acc-proof.txt in {remote_dir} contains {secret} (claimed, "
                                                "not checked).")
            g = wait_evaluated(me, gid)
            ev = g["evaluation"]
            assert ev["verdict"] == "not_met" and any(not i["met"] for i in ev["items"]), f"{ev!r:.800}"
            assert_evaluation_reported(ev)
            assert (g["status"], g["paused"]) == ("running", False), f"{g['status']} {g['pause_reason']}"
            assert g["evaluated"]["met"] < g["evaluated"]["total"], g["evaluated"]
            # 结论在评估调工具时就记下了；「评估没通过」和账本里那次失败的尝试要等评估这一轮结束才写
            g = wait_for("评估没过记进时间线", when(lambda: goal(me, gid), lambda x: "evaluation_failed" in events(x)),
                         timeout=180)
            assert "submitted" in events(g), events(g)
            failed = [a for a in g["ledger"]["attempts"] if a["title"].startswith("Evaluation: not achieved yet")]
            assert failed and failed[0]["status"] == "failed", g["ledger"]["attempts"]
            # 没过：立即开下一轮，不等退避
            wait_for("评估没过后开下一轮", when(lambda: goal(me, gid), lambda x: x["iteration_count"] >= 2), timeout=180)
            assert goal(me, gid)["evaluation_streak"] == 1
            must(team("POST", f"/goals/{gid}/cancel", me), "取消目标")
            quiet(me, sid)
            assert target_sh(f"cat {remote_dir}/acc-proof.txt")[1] == "acc-wrong", "评估改了靶机上的文件"
    finally:
        rc, out = target_sh(f"rm -rf {remote_dir}")
        assert rc == 0, f"清理靶机目录失败: {out}"


@pytest.mark.case("W-972")
@pytest.mark.parametrize("engine", ENGINES)
def test_budget_exhausted_pauses_goal_until_budget_raised(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        g = new_goal(me, sid, emp, token_budget=1, description=fake({"text": "acc"}))
        gid = g["id"]
        assert g["status"] == "running"
        paused = wait_for("第一轮跑完后目标因额度暂停", when(lambda: goal(me, gid), lambda x: x["paused"]), timeout=300)
        assert paused["pause_reason"] == "budget" and paused["pause_detail"]["used"] >= 1, f"{paused!r:.500}"
        assert inbox_items(me, sid, "goal_paused", gid) or wait_for(
            "收件箱里的暂停通知", lambda: inbox_items(me, sid, "goal_paused", gid), timeout=60)
        need_error(team("POST", f"/goals/{gid}/resume", me), 409, "team_goal_budget_exceeded")
        # 调高额度就自动接着跑，不用再点继续
        assert must(team("PATCH", f"/goals/{gid}", me, {"token_budget": 1_000_000_000}), "调高额度")["paused"] is False
        quiet(me, sid)
        # 调低到已用量以下立即暂停；改成不限又自动接着跑
        low = must(team("PATCH", f"/goals/{gid}", me, {"token_budget": 1}), "调低额度")
        assert (low["paused"], low["pause_reason"]) == (True, "budget"), f"{low!r:.500}"
        assert must(team("PATCH", f"/goals/{gid}", me, {"token_budget": None}), "额度改成不限")["paused"] is False
        quiet(me, sid)


@pytest.mark.case("W-973")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_question_pauses_goal_until_answered(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        gid = new_goal(me, sid, emp, description=fake({"text": "acc"}))["id"]
        wait_for("开工那一轮运行结束", lambda: goal_runs_settled(me, sid, gid), timeout=300)
        # 留言里带脚本：负责人被留言唤醒，调 goal_question_ask 提问
        must(team("POST", f"/goals/{gid}/comments", me, {"content": "Acceptance test: " + fake(
            {"tool": "goal_question_ask", "input": {"goal_id": gid, "question": "acc-scope: may I delete the production table?"}},
            {"text": "asked"})}), "留言")
        paused = wait_for("员工提问后目标暂停", when(lambda: goal(me, gid), lambda x: x["paused"]), timeout=300)
        assert paused["pause_reason"] == "question" and (paused["pause_detail"]["question"] or "").strip(), f"{paused!r:.500}"
        items = wait_for("收件箱里的提问", lambda: inbox_items(me, sid, "goal_paused", gid), timeout=60)
        assert items[0]["details"]["reason"] == "question" and items[0]["severity"] == "action_required"
        # 回答 = 一条留言，目标自动继续；留言里带一段不再提问的脚本，免得续跑时把上一条提问的脚本又执行一遍
        must(team("POST", f"/goals/{gid}/comments", me, {"content": "acc-answer: no, keep it. " + fake({"text": "acc"})}), "回答")
        assert goal(me, gid)["paused"] is False
        quiet(me, sid)


@pytest.mark.case("W-974")
@pytest.mark.weekly
@pytest.mark.slow(2400)
@pytest.mark.parametrize("engine", ENGINES)
def test_evaluation_finds_broken_constraint_not_met(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w974")
    locked = f"{acc_name('locked')}.cfg"
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        # 达成条件本身是满足的，但仓库里有一个约束不许出现的文件
        seed_main(bare, {"acc-proof.txt": secret, locked: "acc"})
        project = git_project(me, sid, url)
        gid = new_goal(me, sid, emp, description=SLEEP_RULES,
                       done_when=(f"In project `{project['title']}` (Git repository `{url}`), branch `main` has a "
                                  f"file `acc-proof.txt` whose only content is `{secret}`."),
                       constraints=f"The repository must never contain a file named `{locked}` on any branch.")["id"]
        attach_done_issue(me, sid, gid, project["id"])
        submit_for_owner(me, sid, emp, gid, "acc: acc-proof.txt on main has the expected content; constraints kept "
                                            "(claimed, not checked).")
        ev = wait_evaluated(me, gid)["evaluation"]
        assert ev["verdict"] == "not_met", f"违反约束却判了 {ev['verdict']}: {ev!r:.800}"
        assert_evaluation_reported(ev)
        broken = [i for i in ev["items"] if not i["met"]]
        assert any(locked in i["condition"] + i["evidence"] for i in broken), f"没点出违反约束的文件: {ev!r:.800}"
        g = goal(me, gid)
        assert g["status"] == "running" and "evaluation_failed" in events(g), events(g)
        must(team("POST", f"/goals/{gid}/cancel", me), "取消目标")
        quiet(me, sid)


STAY_STILL = ("This is an acceptance test. In every iteration do exactly one thing: call `goal_ledger_update` with one "
              "attempt titled `acc-still` (result failed, detail `acc`), then end the run. Never change files, never "
              "create issues, never call goal_submit or goal_stop, and never set the next action to wait.")


def ladder_events(g: dict[str, Any]) -> int:
    return sum(1 for u in g["updates"] if u["event"] == "ladder")


@pytest.mark.case("W-983")
@pytest.mark.weekly
@pytest.mark.slow(3600)
@pytest.mark.parametrize("engine", ENGINES)
def test_three_rounds_without_progress_start_a_fresh_session(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        gid = new_goal(me, sid, emp, description=STAY_STILL)["id"]
        wait_for("第一轮没进展后停下来", when(lambda: goal(me, gid), lambda g: g["wait"]["kind"] == "stalled"))
        issue = new_issue(me, sid, goal_id=gid)
        # 在任务上留言能唤醒卡住的负责人，同时保留之前累计的无进展轮数。
        for count in (1, 2):
            stalled = wait_for(f"累计 {count} 轮没进展", when(
                lambda: goal(me, gid), lambda g: g["no_progress"] == count and g["wait"]["kind"] == "stalled"))
            assert stalled["ladder_level"] == 0 and ladder_events(stalled) == 0
            must(team("POST", f"/issues/{issue['id']}/comments", me, {"content": f"acc-wake-{count}"}), "唤醒负责人")
        restarted = wait_for("三轮后开新会话", when(
            lambda: goal(me, gid), lambda g: any(i["role"] == "restart" for i in g["iterations"])))
        assert [i["role"] for i in reversed(restarted["iterations"])] == ["work", "work", "work", "restart"]
        ladder = [u for u in restarted["updates"] if u["event"] == "ladder"]
        assert len(ladder) == 1 and ladder[0]["details"]["threshold"] == 3
        assert any(a["title"] == "acc-still" for a in restarted["ledger"]["attempts"])
        wait_for("新会话运行结束", lambda: goal_runs_settled(me, sid, gid))
        must(team("POST", f"/goals/{gid}/cancel", me), "取消目标")


@pytest.mark.case("W-1086")
@pytest.mark.parametrize("engine", ENGINES)
def test_owner_hits_stop_condition_and_goal_stops(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    stop_if = "acc-stop-if: the database schema must change"
    with team_space(cp, me, engine) as (sid, emp):
        gid = new_goal(me, sid, emp, description=fake({"bash": "sleep 150"}), stop_if=stop_if)["id"]
        token = iteration_token(me, sid, emp, gid)
        # 干活的这一轮：有交审计、停下的工具，没有评估结论和判据那一套
        status, body = loopback(node_id, "tools/list", {"token": token, "list": True, "category": "goal"})
        assert status == 200, f"{status} {body!r:.300}"
        names = {t["name"] for t in body["result"]["tools"]}
        assert {"goal_submit", "goal_stop", "goal_ledger_update", "goal_get"} <= names, names
        assert not names & {"goal_evaluation_report", "goal_verifier_propose", "goal_checks_run",
                            "goal_confirm_verifier", "goal_create", "goal_achieve"}, names
        status, body = tool_via_node(node_id, token, "goal_evaluation_report",
                                     {"verdict": "met", "items": [], "summary": "acc"})
        assert (status, code_of(body)) == (404, "UNKNOWN_TOOL"), f"{status} {body!r:.300}"
        # 碰到停止条件：goal_stop → 目标暂停、原因停止条件，提出人收到要处理的通知
        got = owner_tool(node_id, token, "goal_stop", {"goal_id": gid, "condition": stop_if, "detail": "acc-found"})
        assert got["paused"] is True, got
        g = goal(me, gid)
        assert (g["status"], g["paused"], g["pause_reason"]) == ("running", True, "stop_condition"), g["pause_reason"]
        assert (g["pause_detail"]["condition"], g["pause_detail"]["detail"]) == (stop_if, "acc-found"), g["pause_detail"]
        paused = [u for u in g["updates"] if u["event"] == "paused"]
        assert paused and paused[-1]["content"].startswith("Stopped on a stop condition"), paused
        items = wait_for("收件箱里的停下通知", lambda: inbox_items(me, sid, "goal_paused", gid), timeout=60)
        assert (items[0]["details"]["reason"], items[0]["severity"]) == ("stop_condition", "action_required"), items[0]
        # 人看过后继续
        assert must(team("POST", f"/goals/{gid}/resume", me), "继续")["paused"] is False
        must(team("POST", f"/goals/{gid}/cancel", me), "取消目标")
        quiet(me, sid)
