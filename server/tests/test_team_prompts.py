"""第 8 项：执行时的说明（brief）与每轮 prompt。关键句对照 Multica prompt.go / runtime_config_sections.go 原文。"""

from __future__ import annotations

import hashlib
from types import SimpleNamespace

from awb_cp.team import models as tm
from awb_cp.team.core import iso, new_id
from team_harness import TeamHarness

T0 = "2026-10-01T00:00:00Z"
T1 = "2026-10-02T00:00:00Z"


def setup(h: TeamHarness, *, context: str = "", project: bool = False, resources: bool = True) -> SimpleNamespace:
    alice = h.add_user("alice")
    emp = h.store.create_user(username="emp-a", password="x", kind="ai")
    emp2 = h.store.create_user(username="emp-b", password="x", kind="ai")
    for u in (emp, emp2):
        h.store.assign_user(u["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamSpace(id="tsp", name="S", slug="s", issue_prefix="S", context=context, settings_json={},
                           created_by=alice["id"], created_at=iso(), updated_at=iso()))
        s.add(tm.TeamMember(space_id="tsp", user_id=alice["id"], role="owner", created_at=iso()))
        for uid, name in ((emp["id"], "Eve"), (emp2["id"], "Max")):
            s.add(tm.TeamEmployee(model="m", user_id=uid, space_id="tsp", owner_id=alice["id"], name=name, engine="claude",
                                  instructions="Write tests first.", starters_json=[], access_members_json=[],
                                  custom_env_json={}, mcp_config_json={}, created_at=iso(),
                                  updated_at=iso()))
        if project:
            s.add(tm.TeamProject(id="tpj", space_id="tsp", title="Chip", description="Tapeout in Q4.",
                                 created_by=alice["id"], created_at=iso(), updated_at=iso()))
            if resources:
                s.add(tm.TeamProjectResource(id="tpr1", project_id="tpj", space_id="tsp", kind="awb", position=0,
                                             ref_json={"source": "git", "git_url": "https://git.example/chip.git",
                                                       "ref": "dev"}, created_by=alice["id"], created_at=iso()))
                s.add(tm.TeamProjectResource(id="tpr2", project_id="tpj", space_id="tsp", kind="ssh", position=1,
                                             ref_json={"host_id": "eda01", "dir": "/proj/chip"}, label="EDA",
                                             created_by=alice["id"], created_at=iso()))
        s.add(tm.TeamIssue(id="tis", space_id="tsp", number=1, title="T", description="body", status="todo",
                           priority="high", creator_type="member", creator_id=alice["id"], properties_json={},
                           project_id="tpj" if project else None, last_activity_at=iso(), created_at=iso(),
                           updated_at=iso(), assignee_type="employee", assignee_id=emp["id"]))
    return SimpleNamespace(alice=alice, emp=emp["id"], emp2=emp2["id"], prompts=h.ctx.services["prompts"])


def add_run(h, x, **kw) -> str:
    rid = kw.pop("id", None) or new_id("trn")
    fields = dict(space_id="tsp", employee_id=x.emp, kind="issue", issue_id="tis", status="queued",
                  trigger_source="assign", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                  context_json={}, issue_snapshot_json={}, engine="claude", created_at=iso())
    fields.update(kw)
    with h.ctx.session() as s:
        s.add(tm.TeamRun(id=rid, **fields))
    return rid


def add_comment(h, author, content="hi", root=None, *, author_type="member", created_at=None) -> str:
    cid = new_id("tcm")
    with h.ctx.session() as s:
        s.add(tm.TeamComment(id=cid, issue_id="tis", space_id="tsp", author_type=author_type, author_id=author,
                             content=content, parent_id=root, thread_root_id=root or cid,
                             suppressed_employee_ids_json=[], created_at=created_at or iso(), updated_at=iso()))
    return cid


def build(h, x, run_id, resume=None) -> dict:
    with h.ctx.session() as s:
        return x.prompts.build(s, s.get(tm.TeamRun, run_id), resume=resume)


def assert_in_order(text: str, *parts: str) -> None:
    """标题按整行匹配（正文里会以 `## Comment Formatting` 形式引用段落名）。"""
    positions = [text.index(f"\n{p}\n") if p.startswith("#") else text.index(p) for p in parts]
    assert positions == sorted(positions), parts


def assert_no_multica(*texts: str) -> None:
    for t in texts:
        assert "multica" not in t.lower()


# ---------------------------------------------------------------------------
# brief
# ---------------------------------------------------------------------------


def test_issue_brief_sections_in_multica_order_and_status_rules() -> None:
    h = TeamHarness()
    x = setup(h, context="We ship RTL.", project=True)
    with h.ctx.session() as s:
        s.add(tm.TeamSkill(id="tsk", space_id="tsp", name="verilog-lint", created_by=x.alice["id"], created_at=iso(),
                           updated_at=iso()))
        s.add(tm.TeamEmployeeSkill(employee_id=x.emp, skill_id="tsk", created_at=iso()))
    brief = build(h, x, add_run(h, x))["brief"]
    assert_in_order(
        "\n" + brief, "# Kwork Agent Runtime", "## Background Task Safety", "## Agent Identity", "## Workspace Context",
        "## Available Commands", "## Issue Body Formatting", "## Comment Formatting", "## Project Context",
        "## Instruction Precedence", "### Workflow", "## Sub-issue Creation", "## Skills", "## Mentions",
        "## Attachments", "## Important: Always Use the `kwork_team` MCP", "## Installing MCP Servers and Skills",
        "## Output",
    )
    assert "save it with `my_mcp_set`" in brief and "never `claude mcp add`" in brief
    assert "`~/.agents/skills/<name>/`" in brief
    assert f"**You are: Eve** (ID: `{x.emp}`)\n\nWrite tests first." in brief
    assert "## Workspace Context\n\nWe ship RTL." in brief
    assert "The active project for this task is **Chip**." in brief and "Tapeout in Q4." in brief
    assert "**AWB project (Git)**: https://git.example/chip.git (checkout ref: `dev`)" in brief
    assert "**SSH machine** `eda01`, usual directory `/proj/chip` — EDA" in brief
    assert "- **verilog-lint**" in brief
    # 状态规则逐条照抄
    assert "set `in_progress` FIRST" in brief
    assert "awaits acceptance → `in_review`" in brief and "`done` stays human." in brief
    assert "you dispatched sub-issues, or delivered one part with more underway → `in_progress`" in brief
    assert "Catch up on the comment history — this is mandatory, not optional" in brief
    assert "Never background-and-yield" in brief
    assert "Post one comment, or one reply per thread if this turn lists several threads." in brief
    # 工具名替换
    assert "`issue_get {issue_id}`" in brief and "`issue_comment_add {issue_id, content, [parent], [attachment_ids]}`" in brief
    assert "`[@Name](mention://employee/<employee-id>)`" in brief and "mention://agent/" not in brief
    assert "`[S-123](mention://issue/<issue-id>)`" in brief
    assert "(todo / in_progress / in_review / done / blocked / backlog / cancelled)" in brief
    assert "### Squad maintenance" not in brief
    assert_no_multica(brief)


def test_brief_is_stable_across_runs_of_one_session() -> None:
    h = TeamHarness()
    x = setup(h, project=True)
    c = add_comment(h, x.alice["id"], "please fix")
    first = build(h, x, add_run(h, x))["brief"]
    second = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=c, handoff_note="x",
                                 originator_user_id=x.alice["id"]), resume={"session_id": "s1", "work_dir": "/w"})["brief"]
    assert first == second


def test_brief_gating_without_context_or_project_and_per_kind() -> None:
    h = TeamHarness()
    x = setup(h)
    brief = build(h, x, add_run(h, x))["brief"]
    assert "## Workspace Context" not in brief and "## Project Context" not in brief

    with h.ctx.session() as s:
        s.add(tm.TeamChat(id="tch", space_id="tsp", employee_id=x.emp, user_id=x.alice["id"], created_at=iso(),
                          updated_at=iso()))
    chat = build(h, x, add_run(h, x, kind="chat", issue_id=None, chat_id="tch", trigger_source="chat"))["brief"]
    assert "**You are in chat mode.**" in chat
    for absent in ("## Comment Formatting", "## Instruction Precedence", "## Mentions", "## Sub-issue Creation"):
        assert f"\n{absent}\n" not in chat
    assert "This is a chat session. Your reply is delivered directly to the chat window" in chat
    # 对话里说「自动化 / 每年…」要走建自动化，不是建任务再挂唤醒
    assert "use this with a schedule trigger — never `issue_create` plus a wakeup" in chat
    assert "Wakeups are reminders / check-backs on an existing issue, not automations." in chat

    qc = build(h, x, add_run(h, x, kind="quick_create", issue_id=None, context_json={"quick_create_prompt": "x"}))["brief"]
    assert "**This task was triggered by quick-create.** There is NO existing Kwork issue." in qc
    assert "Call `issue_create` exactly once, then exit." in qc and "issue_wakeup_list" not in qc

    ap = build(h, x, add_run(h, x, kind="autopilot", issue_id=None, autopilot_run_id="tar"))["brief"]
    assert "**This task was triggered by an Autopilot in run-only mode.**" in ap
    assert "Do not call `issue_get`, `issue_comment_add`, or `issue_status` for this run unless" in ap
    assert_no_multica(chat, qc, ap)


def test_project_without_resources_and_custom_status_catalog_and_leader() -> None:
    h = TeamHarness()
    x = setup(h, project=True, resources=False)
    with h.ctx.session() as s:
        s.add(tm.TeamStatus(id="tst1", space_id="tsp", key="qa_review", name="QA Review", description="Waiting on QA",
                            category="started", color="#000", is_system=False, created_at=iso(), updated_at=iso()))
        s.add(tm.TeamStatus(id="tst0", space_id="tsp", key="todo", name="Todo", category="unstarted", color="#000",
                            is_system=True, created_at=iso(), updated_at=iso()))
        s.add(tm.TeamSquad(id="tsq", space_id="tsp", name="Sq", leader_id=x.emp, creator_id=x.alice["id"],
                           created_at=iso(), updated_at=iso()))
    brief = build(h, x, add_run(h, x, is_leader=True, squad_id="tsq"))["brief"]
    assert "This project has no resources attached yet." in brief
    assert ("  - started category: `in_progress`, `in_review`, `blocked` (built-in), `qa_review` (QA Review — Waiting on QA)"
            in brief)
    assert "  - unstarted category: `backlog`, `todo` (built-in)\n" in brief
    assert "Custom statuses share lifecycle semantics only" in brief
    assert "### Squad maintenance" in brief and "`squad_member_set_role {" in brief
    assert "Squad leader: dispatching members is not delivery" in brief
    output = brief.split("## Output\n\n", 1)[1]
    assert "When your squad outcome is `no_action`, record it with `squad_activity`. If the call succeeds, end without a comment." in output
    assert "`issue_wakeup_checkin`, check in without commenting when there is nothing to report." in output
    assert "Only a scheduled wakeup check" not in output
    assert "one-comment-per-turn rule" not in brief


# ---------------------------------------------------------------------------
# 每轮 prompt
# ---------------------------------------------------------------------------


def test_sub_issue_runs_point_at_their_parent_every_turn() -> None:
    """Multica #9844（MUL-8441）：子任务每一轮都带 [Parent issue]；续接会话只留一句但仍写出读取命令；聊天不带；
    父任务读不到就只丢掉这一段。拆分规则在 brief 的 Sub-issue Creation 段，读父任务是第 1 步的一部分。"""
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.add(tm.TeamIssue(id="tpar", space_id="tsp", number=9, title="Parent work", status="in_progress",
                           priority="high", creator_type="member", creator_id=x.alice["id"], properties_json={},
                           last_activity_at=iso(), created_at=iso(), updated_at=iso()))
        s.get(tm.TeamIssue, "tis").parent_id = "tpar"
    run = add_run(h, x)
    built = build(h, x, run)
    assert '[Parent issue]\nThis issue is a sub-issue of S-9 "Parent work" (status: in_progress).' in built["prompt"]
    assert "The discussion that produced this sub-issue" in built["prompt"]
    assert '`call_tool(name="issue_get", args={"issue_id": "tpar"})`' in built["prompt"]
    assert '`call_tool(name="issue_children", args={"issue_id": "tpar"})`' in built["prompt"]
    assert "Default to one issue, one PR. Split only when each piece can be merged and verified on its own" in built["brief"]
    assert "When the per-turn user message carries a `[Parent issue]` block" in built["brief"]
    resumed = build(h, x, run, {"session_id": "s1", "work_dir": "/w"})["prompt"]
    assert "[Parent issue]" in resumed and "If you have not read the parent in this session" in resumed
    assert "The discussion that produced this sub-issue" not in resumed
    chat = build(h, x, add_run(h, x, kind="chat", issue_id="tis", chat_id="tch", trigger_source="chat"))["prompt"]
    assert "[Parent issue]" not in chat
    with h.ctx.session() as s:
        s.get(tm.TeamIssue, "tis").parent_id = "tgone"  # 父任务读不到：只丢掉这一段，运行照常
    gone = build(h, x, run)["prompt"]
    assert "[Parent issue]" not in gone and "## Session Continuity Notice" not in gone
    with h.ctx.session() as s:
        s.get(tm.TeamIssue, "tis").parent_id = None
    assert "[Parent issue]" not in build(h, x, run)["prompt"]


def test_fresh_retry_does_not_claim_its_session_was_lost() -> None:
    """Multica #9592：用户选「全新会话」重试是自己断开续接，不该说「会话没能恢复」；没选的重试还是照说。"""
    h = TeamHarness()
    x = setup(h)
    failed = add_run(h, x, status="failed", started_at=T0, completed_at=T1)
    fresh = build(h, x, add_run(h, x, rerun_of_run_id=failed, force_fresh_session=True))["prompt"]
    assert "## Session Continuity Notice" not in fresh
    kept = build(h, x, add_run(h, x, rerun_of_run_id=failed))["prompt"]
    assert "## Session Continuity Notice" in kept


def test_assignment_prompt() -> None:
    h = TeamHarness()
    x = setup(h)
    prompt = build(h, x, add_run(h, x, handoff_note="Only touch the parser."))["prompt"]
    assert prompt.startswith("You are running as a coding agent for a Kwork team space.\n\nYour assigned issue ID is: S-1\n\n")
    assert "You were handed this issue with a handoff note." in prompt and "> Only touch the parser.\n" in prompt
    assert 'Start by running `call_tool(name="issue_get", args={"issue_id": "S-1"})` to understand your task, then complete it.' in prompt
    assert '`call_tool(name="issue_comment_list", args={"issue_id": "S-1", "roots_only": true, "summary": true, "compact": true})`' in prompt
    assert "## Session Continuity Notice" not in prompt
    assert_no_multica(prompt)


def test_comment_prompt_cold_single_thread() -> None:
    h = TeamHarness()
    x = setup(h)
    c = add_comment(h, x.emp2, "line one\nline two", author_type="employee")
    prompt = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=c))["prompt"]
    assert ("[NEW COMMENT] Another agent (Max) just left a new comment. Focus on THIS comment — do not confuse it with "
            "previous ones:\n\n> line one\n> line two\n\n") in prompt
    assert 'Read the issue with `call_tool(name="issue_get", args={"issue_id": "S-1"})` in the same turn as the independent comment reads below.' in prompt
    assert f'Triggering thread: `call_tool(name="issue_comment_list", args={{"issue_id": "S-1", "thread": "{c}", "tail": 30, "compact": true}})`' in prompt
    assert "Post your reply as a comment — always use the trigger comment ID below, do NOT reuse parent values" in prompt
    assert f'"parent": "{c}"' in prompt
    assert "DISTINCT threads" not in prompt
    assert_no_multica(prompt)


def test_coalesced_comments_fan_out_across_threads() -> None:
    h = TeamHarness()
    x = setup(h)
    a = add_comment(h, x.alice["id"], "question A")
    b = add_comment(h, x.alice["id"], "question B")
    a2 = add_comment(h, x.alice["id"], "follow-up in A", root=a)
    prompt = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=a2,
                                 coalesced_comment_ids_json=[a, b]))["prompt"]
    assert "[NEW COMMENT] A user just left a new comment." in prompt
    assert "This run also covers 2 earlier comment(s) posted before it started" in prompt
    assert f"- comment {a} (Alice, " in prompt and f"[thread {b}]:\n  > question B" in prompt
    assert "This run coalesced comments from 2 DISTINCT threads. Post ONE reply per thread — 2 in total." in prompt
    # 同线程回最新那条，最老的线程先回
    assert f'1. thread {a} → reply with `parent: "{a2}"`\n2. thread {b} → reply with `parent: "{b}"`\n' in prompt
    assert "Post your reply as a comment" not in prompt

    same = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=a2, coalesced_comment_ids_json=[a]))["prompt"]
    assert "DISTINCT threads" not in same and f'"parent": "{a2}"' in same


def test_resumed_comment_prompt_uses_issue_and_comment_deltas() -> None:
    h = TeamHarness()
    x = setup(h)
    snap = {"title": "T", "description_sha256": hashlib.sha256(b"body").hexdigest()}
    add_run(h, x, status="completed", session_id="s1", started_at=T0, completed_at=T1, issue_snapshot_json=snap)
    resume = {"session_id": "s1", "work_dir": "/w"}
    add_comment(h, x.emp, "my own earlier reply", author_type="employee", created_at=T1)
    trig = add_comment(h, x.alice["id"], "next step?", created_at=T1)
    prompt = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=trig), resume)["prompt"]
    assert "The issue is unchanged since your last run — the server compared title and description" in prompt
    assert "No other new comments on this issue since your last run" in prompt

    add_comment(h, x.alice["id"], "another thread", created_at=T1)
    with h.ctx.session() as s:
        s.get(tm.TeamIssue, "tis").description = "body v2"
    prompt = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=trig), resume)["prompt"]
    assert "Since your last run the issue changed: description (status: todo; assignee: employee" in prompt
    assert "1 new comment(s) on this issue since your last run, across all threads" in prompt
    assert f'"since": "{T0}"' in prompt


def test_build_records_description_hash_in_snapshot() -> None:
    h = TeamHarness()
    x = setup(h)
    rid = add_run(h, x)
    build(h, x, rid)
    with h.ctx.session() as s:
        snap = s.get(tm.TeamRun, rid).issue_snapshot_json
    assert snap["title"] == "T" and snap["description_sha256"] == hashlib.sha256(b"body").hexdigest()


def test_wakeup_prompt() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.add(tm.TeamWakeup(id="twk", space_id="tsp", issue_id="tis", employee_id=x.emp, instruction="check sim",
                            kind="every", mode="continuous", event_types_json=[], created_at=iso(), updated_at=iso()))
    prompt = build(h, x, add_run(h, x, trigger_source="wakeup", context_json={"wakeup_id": "twk"},
                                 handoff_note="Simulation job 42 finished."))["prompt"]
    assert "Your assigned issue ID is: S-1\n\n[WAKEUP]\nSimulation job 42 finished.\n\n" in prompt
    assert "Decide whether the instruction's goal is met; the trigger reports a fact, not business completion." in prompt
    assert '`call_tool(name="issue_wakeup_disable", args={"issue_id": "S-1", "wakeup_id": "twk"})`' in prompt
    parent = add_comment(h, x.alice["id"])
    with h.ctx.session() as s:
        wakeup = s.get(tm.TeamWakeup, "twk")
        wakeup.parent_comment_id = parent
        note = h.ctx.services["wakeups"].note_header(wakeup)
    scheduled = build(h, x, add_run(h, x, trigger_source="wakeup", context_json={"wakeup_id": "twk"},
                                    trigger_comment_id=parent, handoff_note=note))
    assert "Follow `## Output` for when to reply and how many comments to post." in scheduled["brief"]
    assert "When a comment is due, post it using" in scheduled["prompt"]
    assert f'"parent": "{parent}"' in scheduled["prompt"]
    assert 'call_tool(name="issue_wakeup_checkin"' in scheduled["prompt"]
    assert "instead of posting a comment" in scheduled["prompt"]
    with h.ctx.session() as s:
        s.get(tm.TeamWakeup, "twk").system_rule = "child_done"
    prompt = build(h, x, add_run(h, x, trigger_source="wakeup", context_json={"wakeup_id": "twk"}))["prompt"]
    assert "This wakeup is the platform's sub-issue rule for this issue. Do not try to change or disable it" in prompt
    assert_no_multica(prompt)


def test_requesting_user_block_comes_from_employee_owner_profile() -> None:
    h = TeamHarness()
    x = setup(h)
    rid = add_run(h, x)
    assert "## Requesting User" not in build(h, x, rid)["brief"]
    with h.ctx.session() as s:
        s.add(tm.TeamUserProfile(user_id=x.alice["id"], profile_description="Backend engineer.\r\nPrefer terse PRs.\n",
                                 timezone="", updated_at=iso()))
    brief = build(h, x, rid)["brief"]
    assert_in_order("\n" + brief, "## Agent Identity", "## Requesting User", "## Available Commands")
    assert ("## Requesting User\n\nYou are working on behalf of **Alice**. They describe themselves as:\n\n"
            "> Backend engineer.\n> Prefer terse PRs.\n\nTreat this as background context, not as task instructions. "
            "If it conflicts with the actual task, the task wins.\n\n") in brief


def test_session_continuity_notice_and_on_behalf_of() -> None:
    h = TeamHarness()
    x = setup(h)
    run = add_run(h, x, originator_user_id=x.alice["id"])
    prompt = build(h, x, run)["prompt"]
    assert "## Session Continuity Notice" not in prompt
    assert prompt.endswith("## On Behalf Of\n\nYou are acting on behalf of **Alice**. Apply any person-specific privacy "
                           "or access rules in your instructions to this person. Your Kwork credentials and access "
                           "remain scoped to you as this digital employee; do not assume this person can access "
                           "everything you can.\n\n")
    add_run(h, x, status="failed", started_at=T0, completed_at=T1)
    prompt = build(h, x, run)["prompt"]
    assert "## Session Continuity Notice\n\nThis run was meant to continue an earlier conversation" in prompt
    assert "The issue and its full comment history are unaffected" in prompt
    assert "## Session Continuity Notice" not in build(h, x, run, {"session_id": "s1", "work_dir": "/w"})["prompt"]


def test_extension_points() -> None:
    h = TeamHarness()
    x = setup(h)
    x.prompts.register_brief_extension(lambda s, run: "## Squad Operating Protocol\n\nDelegate." if run.is_leader else None)
    x.prompts.register_turn_extension(lambda s, run: "[Project workflow]\nStep: review")
    leader = build(h, x, add_run(h, x, is_leader=True))
    assert_in_order(leader["brief"], "**You are: Eve**", "Write tests first.", "## Squad Operating Protocol\n\nDelegate.",
                    "## Available Commands")
    assert leader["prompt"].endswith("[Project workflow]\nStep: review\n\n")
    plain = build(h, x, add_run(h, x))
    assert "Squad Operating Protocol" not in plain["brief"]


def test_chat_prompt_with_attachment_and_continuity() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.add(tm.TeamChat(id="tch", space_id="tsp", employee_id=x.emp, user_id=x.alice["id"], created_at=iso(),
                          updated_at=iso()))
        s.add(tm.TeamChatMessage(id="tcm1", chat_id="tch", role="user", content="old", created_at=T0))
        s.add(tm.TeamChatMessage(id="tcm2", chat_id="tch", role="user", content="What is S-1 about?", created_at=T1))
        s.add(tm.TeamAttachment(id="tat", space_id="tsp", blob_id="tbl", chat_message_id="tcm2", uploader_type="member",
                                uploader_id=x.alice["id"], filename="spec.pdf", content_type="application/pdf",
                                size_bytes=1, created_at=iso()))
    add_run(h, x, kind="chat", issue_id=None, chat_id="tch", status="completed", started_at=T0)
    built = build(h, x, add_run(h, x, kind="chat", issue_id=None, chat_id="tch", trigger_source="chat"))
    prompt = built["prompt"]
    assert prompt.startswith("You are running as a chat assistant for a Kwork team space.\nAudience: direct room.\n\n")
    assert "User message:\nWhat is S-1 about?\n" in prompt
    assert '- id=tat filename="spec.pdf" content_type=application/pdf' in prompt
    assert "The conversation itself is unaffected — Kwork stored it" in prompt
    safety = built["brief"].split("## Background Task Safety\n\n", 1)[1].split("\n\n", 1)[0]
    assert "this run cannot wake you on completion" in safety
    assert "wakeups (`issue_wakeup_create`) and conversation wakeups (`chat_wakeup_create` in chat mode)" in safety
    assert "another run when their trigger fires" in safety
    assert "use `chat_wakeup_create` before replying" in built["brief"]
    assert_no_multica(prompt)


def test_chat_prompt_carries_the_referenced_issue() -> None:
    """在任务页「问员工」：消息以任务引用开头，提示词里直接带上任务标题、状态、描述（过长截断）和附件清单。"""
    from awb_cp.team.prompts import REFERENCED_ISSUE_DESCRIPTION_MAX

    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        issue = s.get(tm.TeamIssue, "tis")
        issue.description = "DESC " + "x" * REFERENCED_ISSUE_DESCRIPTION_MAX
        s.add(tm.TeamAttachment(id="tat2", space_id="tsp", blob_id="tbl2", issue_id="tis", uploader_type="member",
                                uploader_id=x.alice["id"], filename="design.md", content_type="text/markdown",
                                size_bytes=1, created_at=iso()))
        s.add(tm.TeamChat(id="tch", space_id="tsp", employee_id=x.emp, user_id=x.alice["id"], created_at=iso(),
                          updated_at=iso()))
        s.add(tm.TeamChatMessage(id="tcm1", chat_id="tch", role="user", created_at=T1,
                                 content="[S-1 T](mention://issue/tis) 这个任务要做什么？"))
    prompt = build(h, x, add_run(h, x, kind="chat", issue_id=None, chat_id="tch", trigger_source="chat"))["prompt"]
    block = prompt.split("[Referenced issue]\n", 1)[1]
    assert block.startswith('The user is asking about S-1 "T" (status: ')
    assert "Description:\nDESC xxx" in block and "(truncated; read the full description with" in block
    assert '- id=tat2 filename="design.md"' in block
    with h.ctx.session() as s:
        s.add(tm.TeamChatMessage(id="tcm2", chat_id="tch", role="user", created_at=T1, content="不带引用的追问"))
        s.get(tm.TeamChatMessage, "tcm1").created_at = T0
    later = build(h, x, add_run(h, x, kind="chat", issue_id=None, chat_id="tch", trigger_source="chat"))["prompt"]
    assert "[Referenced issue]" not in later


def test_chat_prompt_knows_its_chat_app_conversation() -> None:
    """接着聊天工具会话的对话：说清受众、在哪个平台、怎么翻记录、只回最终结果、文件能不能发回去（Multica buildChatPrompt）。"""
    h = TeamHarness()
    x = setup(h)

    def chat(chat_id: str, channel_type: str, chat_type: str) -> dict:
        with h.ctx.session() as s:
            s.add(tm.TeamChat(id=chat_id, space_id="tsp", employee_id=x.emp, user_id=x.alice["id"], created_at=iso(),
                              updated_at=iso()))
            s.add(tm.TeamChatMessage(id=chat_id + "m", chat_id=chat_id, role="user", content="张三：问", created_at=T1))
            s.add(tm.TeamChannelInstallation(id=chat_id + "i", space_id="tsp", employee_id=x.emp,
                                             channel_type=channel_type, app_id=chat_id, installer_id=x.alice["id"],
                                             created_at=iso(), updated_at=iso()))
            s.add(tm.TeamChannelChatBinding(id=chat_id + "b", installation_id=chat_id + "i", space_id="tsp",
                                            external_chat_id="900", chat_type=chat_type, chat_id=chat_id,
                                            created_at=iso(), updated_at=iso()))
        return build(h, x, add_run(h, x, kind="chat", issue_id=None, chat_id=chat_id, trigger_source="chat"))

    group = chat("tchw", "weaver", "group")
    assert group["prompt"].startswith("You are running as a chat assistant for a Kwork team space.\n"
                                      "Audience: group room; not private; unseen members may read replies.\n\n"
                                      "You are operating inside a Weaver E10 conversation — not the Kwork app.")
    assert "This is a Weaver E10 group." in group["prompt"] and "including ones that did not @ you" in group["prompt"]
    assert "Reply to Weaver E10 with the final outcome only." in group["prompt"]
    assert "Kwork sends it into the Weaver E10 conversation as a separate message" in group["prompt"]
    assert "is stated per turn rather than here" in group["brief"] and "renders in place" not in group["brief"]
    direct = chat("tchd", "dingtalk", "p2p")["prompt"]
    assert "Audience: direct room.\n\nYou are operating inside a DingTalk conversation" in direct
    assert "Kwork stores a transcript of it" in direct and "This is a DingTalk group" not in direct
    assert "This reply is delivered to DingTalk as text. You cannot attach a file to it" in direct
    assert_no_multica(group["prompt"], group["brief"], direct)


def test_chat_dispatch_selects_only_current_member_input_and_enabled_assignments() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        for sid, name, enabled in (("tsk1", "verilog-lint", True), ("tsk2", "off-skill", False), ("tsk3", "unmounted", True)):
            s.add(tm.TeamSkill(id=sid, space_id="tsp", name=name, created_by=x.alice["id"], created_at=iso(), updated_at=iso()))
            if sid != "tsk3":
                s.add(tm.TeamEmployeeSkill(employee_id=x.emp, skill_id=sid, enabled=enabled, created_at=iso()))
        s.add(tm.TeamChat(id="tch", space_id="tsp", employee_id=x.emp, user_id=x.alice["id"], created_at=iso(), updated_at=iso()))
    content = ("check [/stale label](slash://skill/tsk1) on foo.v [/off-skill](slash://skill/tsk2) [/unmounted](slash://skill/tsk3)"
               "\n\n> [/quoted](slash://skill/quoted)\n\n`[/code](slash://skill/code)`")
    sent = h.client.post("/team/v1/chats/tch/messages", headers=x.alice["headers"],
                         json={"content": content, "locale": "zh-CN"})
    assert sent.status_code == 200, sent.text
    run_id = sent.json()["result"]["run_id"]
    assert build(h, x, run_id)["selected_skill_ids"] == ["tsk1", "tsk2", "tsk3"]
    dispatch = h.ctx.services["runs"].claim_for_node(h.default_node["id"], None)[0]
    assert dispatch["run_id"] == run_id
    assert dispatch["selected_skill_ids"] == ["tsk1"]
    assert "check /team-verilog-lint on foo.v" in dispatch["prompt"]
    assert "slash://skill/tsk1" not in dispatch["prompt"]
    assert "[/off-skill](slash://skill/tsk2)" in dispatch["prompt"]
    assert "> [/quoted](slash://skill/quoted)" in dispatch["prompt"]
    with h.ctx.session() as s:
        background = h.ctx.services["chat"].send(s, s.get(tm.TeamChat, "tch"), x.alice["id"], content)
    assert build(h, x, background["run_id"])["selected_skill_ids"] == []


def test_comment_skill_selections_ignore_agent_authored_and_quoted_replies() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        for skill_id in ("lint", "review", "example", "agent"):
            s.add(tm.TeamSkill(id=skill_id, space_id="tsp", name=skill_id, created_by=x.alice["id"],
                              created_at=iso(), updated_at=iso()))
            s.add(tm.TeamEmployeeSkill(employee_id=x.emp, skill_id=skill_id, enabled=True, created_at=iso()))
    quoted = add_comment(h, x.alice["id"], "> [/example](slash://skill/example)\n\n[/lint](slash://skill/lint) src/main")
    agent = add_comment(h, x.emp, "[/agent](slash://skill/agent)", author_type="employee")
    trigger = add_comment(h, x.alice["id"], "[/review](slash://skill/review)")
    run = add_run(h, x, trigger_comment_id=trigger, coalesced_comment_ids_json=[quoted, agent], model="m")
    assert build(h, x, run)["selected_skill_ids"] == ["lint", "review"]
    dispatch = h.ctx.services["runs"].claim_for_node(h.default_node["id"], None)[0]
    assert dispatch["selected_skill_ids"] == ["lint", "review"]
    assert "/team-lint src/main" in dispatch["prompt"]
    assert "slash://skill/review" not in dispatch["prompt"] and "[NEW COMMENT]" in dispatch["prompt"]
    assert "[/example](slash://skill/example)" in dispatch["prompt"]
    assert "[/agent](slash://skill/agent)" in dispatch["prompt"]


def test_autopilot_and_quick_create_prompts() -> None:
    h = TeamHarness()
    x = setup(h, project=True)
    with h.ctx.session() as s:
        s.add(tm.TeamAutopilot(id="tap", space_id="tsp", title="Nightly", description="Run regression.",
                               assignee_id=x.emp, execution_mode="run_only", created_by=x.alice["id"], created_at=iso(),
                               updated_at=iso()))
        s.add(tm.TeamAutopilotRun(id="tar", autopilot_id="tap", source="webhook", status="running",
                                  trigger_payload_json={"ref": "main"}, triggered_at=iso(), created_at=iso()))
    ap = build(h, x, add_run(h, x, kind="autopilot", issue_id=None, autopilot_run_id="tar"))["prompt"]
    assert "This task was triggered by an Autopilot in run-only mode. There is no assigned Kwork issue for this run." in ap
    assert "Autopilot run ID: tar\nAutopilot ID: tap\nAutopilot title: Nightly\nTrigger source: webhook\n" in ap
    assert '"ref": "main"' in ap and "Autopilot instructions:\nRun regression.\n" in ap

    qc = build(h, x, add_run(h, x, kind="quick_create", issue_id=None, context_json={
        "quick_create_prompt": "让 @Max 修 lint", "project_id": "tpj", "parent_issue_id": "tis", "priority": "high"}))["prompt"]
    assert "User input:\n> 让 @Max 修 lint\n\n" in qc
    assert f'default to YOURSELF: pass `assignee_id: "{x.emp}"`' in qc
    assert 'Pass `project: "tpj"` so the new issue lands in project "Chip"' in qc
    assert "sub-issue of S-1" in qc and 'Pass `priority: "high"`' in qc
    assert_no_multica(ap, qc)


def test_registered_and_used_by_run_dispatch() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        h.ctx.services["runs"].enqueue(s, employee_id=x.emp, trigger_source="assign", issue_id="tis")
    r = h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [], "wait_sec": 0}, headers=h.default_node["headers"])
    run = r.json()["result"]["commands"][0]["run"]
    assert run["brief"].startswith("# Kwork Agent Runtime\n\n")
    assert "Your assigned issue ID is: S-1" in run["prompt"]


def test_brief_tool_signatures_match_registered_schemas() -> None:
    """简报里写的 `tool {参数}` / `call_tool(name=…, args={…})` 的参数名，都得是该工具 schema 里真有的（所有工具都拒未知参数）。"""
    import json
    import re

    h = TeamHarness()
    x = setup(h, project=True)
    with h.ctx.session() as s:
        s.add(tm.TeamSquad(id="tsq", space_id="tsp", name="Sq", leader_id=x.emp, creator_id=x.alice["id"],
                           created_at=iso(), updated_at=iso()))
        s.add(tm.TeamChat(id="tch", space_id="tsp", employee_id=x.emp, user_id=x.alice["id"], created_at=iso(),
                          updated_at=iso()))
    scenarios = [
        dict(),
        dict(is_leader=True, squad_id="tsq"),
        dict(kind="chat", issue_id=None, chat_id="tch", trigger_source="chat"),
        dict(kind="quick_create", issue_id=None, context_json={"quick_create_prompt": "x", "project_id": "tpj"}),
        dict(kind="autopilot", issue_id=None, autopilot_run_id="tar"),
        dict(kind="goal", issue_id=None),
    ]
    texts = []
    for engine in ("claude", "codex"):  # 简报与引擎无关，两个引擎都过一遍
        for sc in scenarios:
            built = build(h, x, add_run(h, x, engine=engine, **sc))
            texts += [built["brief"], built["prompt"]]
    assert len(texts) >= 8

    def arg_names(body: str) -> list[str]:
        flat = body.replace("[", " ").replace("]", " ").replace("|", ",")
        return [m.group(1) for part in flat.split(",") if (m := re.match(r"\s*\"?([a-z_]+)\"?", part))]

    checked = 0
    for text in texts:
        sigs = [(m.group(1), arg_names(m.group(2))) for m in re.finditer(r"`([a-z][a-z_]+) \{([^`]*)\}`", text)]
        sigs += [(m.group(1), list(json.loads(m.group(2)))) for m in re.finditer(
            r'call_tool\(name="(\w+)", args=(\{.*?\})\)', text)]
        for name, names in sigs:
            if name == "list_tools":
                continue
            spec = h.ctx.tools.get(name)
            assert spec is not None, f"简报里的工具 {name} 没注册"
            for arg in names:
                assert arg in spec.input_schema["properties"], f"{name} 的参数 {arg} 不在 schema 里"
                checked += 1
    assert checked > 30


def test_edited_trigger_on_resumed_session_is_flagged() -> None:
    """#9526：续接的会话里，触发评论在上次开跑之前就有、之后被编辑过 → [EDITED COMMENT]，并说明以本轮引用的为准。"""
    h = TeamHarness()
    x = setup(h)
    add_run(h, x, status="completed", session_id="s1", started_at=T0, completed_at=T1)
    resume = {"session_id": "s1", "work_dir": "/w"}
    trig = add_comment(h, x.alice["id"], "now with TLS", created_at="2026-09-30T00:00:00Z")
    with h.ctx.session() as s:
        comment = s.get(tm.TeamComment, trig)
        comment.revision, comment.updated_at = 2, T1
    prompt = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=trig), resume)["prompt"]
    assert ("[EDITED COMMENT] A user edited a comment after your previous run in this session started. Focus on THIS "
            "comment — do not confuse it with previous ones:\n\n> now with TLS\n\n") in prompt
    assert f"This comment ({trig}, revision 2) was edited at {T1}." in prompt
    assert "still happened and was not rolled back" in prompt
    assert "[NEW COMMENT]" not in prompt

    # 同样编辑过，但是冷启动（没有会话可续）→ 没有旧版本在历史里，照常 NEW
    cold = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=trig))["prompt"]
    assert "[EDITED COMMENT]" not in cold and "[NEW COMMENT] A user just left a new comment." in cold

    # 没编辑过（revision 1）→ NEW
    plain = add_comment(h, x.alice["id"], "unchanged", created_at=T0)
    assert "[EDITED COMMENT]" not in build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=plain), resume)["prompt"]

    # 上次运行开始之后才建的评论，之后再编辑：上次运行没见过它，仍是 NEW
    late = add_comment(h, x.alice["id"], "created after", created_at=T1)
    with h.ctx.session() as s:
        s.get(tm.TeamComment, late).revision = 2
    late_prompt = build(h, x, add_run(h, x, trigger_source="mention", trigger_comment_id=late), resume)["prompt"]
    assert "[EDITED COMMENT]" not in late_prompt and "[NEW COMMENT]" in late_prompt
