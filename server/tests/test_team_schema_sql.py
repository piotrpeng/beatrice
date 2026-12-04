"""生产 SQL 里 Team 表的生成段必须与 ORM 一致（改了 models 跑 `python -m awb_cp.team.schema_sql --write`）。"""

from __future__ import annotations

from awb_cp.team.schema_sql import (
    BEGIN, END, SQL_DIR, TARGETS, TEAM_UPGRADE_TARGET, image_sizes_upgrade, issue_requester_upgrade, issue_unread_upgrade,
    project_access_upgrade, render,
)


def test_generated_team_tables_match_orm() -> None:
    block = render()
    for name in TARGETS:
        text = (SQL_DIR / name).read_text(encoding="utf-8")
        start = text.index(BEGIN)
        end = text.index(END) + len(END) + 1
        assert text[start:end] == block, f"{name} 的 Team 表段落后于 ORM，跑 python -m awb_cp.team.schema_sql --write"
    upgrade = (SQL_DIR / TEAM_UPGRADE_TARGET).read_text(encoding="utf-8")
    assert issue_requester_upgrade() in upgrade
    assert image_sizes_upgrade() in upgrade
    assert project_access_upgrade() in upgrade
    assert issue_unread_upgrade() in upgrade


def test_startup_retains_existing_automation_runs_with_unknown_project_scope() -> None:
    from sqlalchemy import create_engine, text

    from awb_cp.control_store import ControlStore
    from awb_cp.team.models import TeamAutopilotRun

    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE team_autopilot_runs DROP COLUMN project_scope_json"))
        conn.execute(text(
            "INSERT INTO team_autopilot_runs (id, autopilot_id, source, status, event, triggered_at, created_at) "
            "VALUES ('run', 'automation', 'webhook', 'completed', '', 'time', 'time')"
        ))
    store = ControlStore(engine=engine)
    with store._session() as session:
        row = session.get(TeamAutopilotRun, "run")
        assert row is not None and row.project_scope_json is None


def test_startup_keeps_unread_without_a_saved_run() -> None:
    from sqlalchemy import create_engine, text

    from awb_cp.control_store import ControlStore
    from awb_cp.team.models import TeamIssueUnread

    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE team_issue_unread DROP COLUMN run_id"))
        conn.execute(text("INSERT INTO team_issue_unread (user_id, issue_id, created_at) VALUES ('u', 'i', 't')"))
    store = ControlStore(engine=engine)
    with store._session() as session:
        mark = session.get(TeamIssueUnread, ("u", "i"))
        assert mark is not None and mark.run_id is None and mark.created_at == "t"


def test_startup_backfills_direct_issue_requesters_without_attributing_channels() -> None:
    from sqlalchemy import create_engine, select, text

    from awb_cp.control_store import ControlStore
    from awb_cp.team import models as tm
    from awb_cp.team.core import iso

    engine = create_engine("sqlite://", future=True)
    store = ControlStore(engine=engine)
    now = iso()
    with store._session() as session:
        for number, (key, kind, chat_id, run_space) in enumerate((
                ("quick", "quick_create", None, "s"), ("private", "chat", "private-chat", "s"),
                ("channel", "chat", "channel-chat", "s"), ("other-space", "quick_create", None, "elsewhere")), 1):
            if chat_id:
                session.add(tm.TeamChat(id=chat_id, space_id="s", user_id="u", employee_id="e", created_at=now, updated_at=now))
            session.add(tm.TeamRun(id=f"run-{key}", space_id=run_space, employee_id="e", originator_user_id="u",
                                   kind=kind, chat_id=chat_id, status="completed", engine="claude", created_at=now))
            session.add(tm.TeamIssue(id=key, space_id="s", number=number, title=key, creator_type="employee", creator_id="e",
                                     origin_type=kind, origin_id=f"run-{key}", created_at=now, updated_at=now, last_activity_at=now))
        session.add(tm.TeamChannelChatBinding(id="binding", installation_id="ding", space_id="s", chat_id="channel-chat",
                                              external_chat_id="group", chat_type="group", created_at=now, updated_at=now))
    with engine.begin() as conn:
        conn.execute(text("DROP INDEX idx_team_issues_requester"))
        conn.execute(text("ALTER TABLE team_issues DROP COLUMN requester_user_id"))

    store = ControlStore(engine=engine)
    with store._session() as session:
        values = dict(session.execute(select(tm.TeamIssue.id, tm.TeamIssue.requester_user_id)).all())
        assert values == {"quick": "u", "private": "u", "channel": None, "other-space": None}
        session.get(tm.TeamRun, "run-quick").originator_user_id = "changed"
    store = ControlStore(engine=engine)
    with store._session() as session:
        assert session.get(tm.TeamIssue, "quick").requester_user_id == "u"


def test_startup_drops_retired_team_employee_custom_args_column() -> None:
    """预发布库上的 team_employees.custom_args_json 启动时删掉（ORM 已没有这一列）。"""
    from sqlalchemy import create_engine, inspect, text
    from awb_cp.control_store import ControlStore

    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE team_employees ADD COLUMN custom_args_json JSON"))
        conn.execute(text("INSERT INTO team_employee_revisions (id, space_id, employee_id, actor_type, actor_id,"
                          " action, field, created_at) VALUES ('r1', 's', 'e', 'member', 'u', 'update',"
                          " 'custom_args', 't'), ('r2', 's', 'e', 'member', 'u', 'update', 'model', 't')"))
    ControlStore(engine=engine)
    assert "custom_args_json" not in {c["name"] for c in inspect(engine).get_columns("team_employees")}
    with engine.connect() as conn:
        assert conn.execute(text("SELECT id FROM team_employee_revisions")).scalars().all() == ["r2"]
    ControlStore(engine=engine)  # 可重入



def test_startup_migrates_folder_grouping_without_resetting_other_project_preferences() -> None:
    from sqlalchemy import create_engine

    from awb_cp.control_store import ControlStore
    from awb_cp.team.models import TeamProjectPreference

    engine = create_engine("sqlite://", future=True)
    store = ControlStore(engine=engine)
    config = {"mode": "board", "group": "folder", "sort": "last_activity_at", "dir": "desc",
              "hidden": ["start_date"], "filters": {"status": ["planned"]}}
    with store._session() as session:
        session.add(TeamProjectPreference(space_id="s", user_id="u", config_json=config))
        session.add(TeamProjectPreference(space_id="s", user_id="v", config_json={**config, "group": "lead"}))

    store = ControlStore(engine=engine)
    with store._session() as session:
        assert session.get(TeamProjectPreference, ("s", "u")).config_json == {**config, "group": "none"}
        assert session.get(TeamProjectPreference, ("s", "v")).config_json == {**config, "group": "lead"}


def test_startup_enables_host_tools_for_existing_employees():
    from sqlalchemy import text
    from awb_cp.control_store import ControlStore
    from team_harness import TeamHarness
    from test_team_runs import setup

    harness = TeamHarness()
    employee = setup(harness).emp
    with harness.store.engine.begin() as conn:
        conn.execute(text("ALTER TABLE team_employees DROP COLUMN host_enabled"))
    ControlStore(engine=harness.store.engine)
    with harness.store.engine.connect() as conn:
        assert conn.execute(text("SELECT host_enabled FROM team_employees WHERE user_id = :id"),
                            {"id": employee}).scalar_one() == 1
