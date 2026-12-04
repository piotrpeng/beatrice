"""字段上限：超长报错不截断，校验在写库 / 建目录 / 调外部服务之前。

列是 MySQL TEXT / VARCHAR，超长写库会失败（严格模式）或被截断；这些用例锁住各入口先挡住。
"""
from __future__ import annotations

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import create_engine, event
from sqlalchemy.pool import StaticPool

from awb_common.avatar import AVATAR_TEXT_MAX, AvatarInvalid, check_avatar_value
from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_common.store.types import Operator
from awb_common.store.workspaces import WORKSPACE_NAME_MAX, WorkspaceMixin
from awb_cp import client_release
from awb_cp.client_release import ClientReleaseError
from awb_cp.control_store import ControlStore
from awb_cp.service import ControlPlaneError, ControlPlaneService, ValidationError
from awb_cp.team import comments, cron, employees, goals, issues, squads
from awb_cp.team.autopilots import AutopilotService, validate_title_template
from awb_cp.team.core import LONG_TEXT_MAX, TeamError, check_len
from awb_node.tools.gitlab_issues import DESC_MAX, _build_description
from awb_node.workspace.fs import FsError, _validate_ssh_host


# --- Team ------------------------------------------------------------------


def test_long_text_limit_fits_mysql_text_column() -> None:
    assert LONG_TEXT_MAX * 4 <= 65535  # 每字最多 4 字节也装得进 TEXT
    assert check_len("x" * LONG_TEXT_MAX, "description", LONG_TEXT_MAX) == "x" * LONG_TEXT_MAX
    with pytest.raises(TeamError) as err:
        check_len("x" * (LONG_TEXT_MAX + 1), "description", LONG_TEXT_MAX)
    assert err.value.status == 400


def test_goal_settings_reject_overlong_fields_instead_of_truncating() -> None:
    base = {"title": "t", "done_when": "done"}
    assert goals._settings({**base, "title": "a" * 512}, create=True)["title"] == "a" * 512
    with pytest.raises(TeamError):
        goals._settings({**base, "title": "a" * 513}, create=True)
    with pytest.raises(TeamError):
        goals._settings({**base, "description": "a" * (LONG_TEXT_MAX + 1)}, create=True)


def test_goal_token_budget_has_an_upper_bound() -> None:
    base = {"title": "t", "done_when": "done"}
    assert goals._settings({**base, "token_budget": goals.MAX_TOKEN_BUDGET}, create=True)["token_budget"] \
        == goals.MAX_TOKEN_BUDGET
    with pytest.raises(TeamError):
        goals._settings({**base, "token_budget": goals.MAX_TOKEN_BUDGET + 1}, create=True)


def test_comment_limit_is_the_text_column_capacity() -> None:
    assert comments._content("a" * 65535) == "a" * 65535
    with pytest.raises(TeamError):
        comments._content("a" * 65536)


def test_cron_expression_longer_than_its_column_is_rejected() -> None:
    long_expr = "0 " + ",".join(["1"] * 70) + " * * *"
    assert len(long_expr) > cron.CRON_MAX
    with pytest.raises(cron.CronError):
        cron.parse(long_expr)
    assert cron.parse("0 9 * * 1-5").expr == "0 9 * * 1-5"


def test_autopilot_template_and_signing_secret_error_instead_of_truncating() -> None:
    validate_title_template("x" * 256)
    with pytest.raises(TeamError):
        validate_title_template("x" * 250 + "{{date}}")  # 截断会留下半截 {{da
    assert AutopilotService._signing_secret("s" * 256) == "s" * 256
    with pytest.raises(TeamError):
        AutopilotService._signing_secret("s" * 257)


def test_property_name_is_limited_to_32_without_silent_truncation() -> None:
    assert issues._label_name("p" * 32, 32) == "p" * 32
    with pytest.raises(TeamError):
        issues._label_name("p" * 33, 32)


def test_copy_name_keeps_the_suffix_when_the_source_name_is_at_the_limit() -> None:
    name = employees.with_suffix("n" * employees.MAX_NAME, employees.COPY_SUFFIX)
    assert len(name) == employees.MAX_NAME
    assert name.endswith(employees.COPY_SUFFIX)


def test_squad_name_is_stripped_before_the_length_check() -> None:
    assert squads._text("  " + "q" * 128 + "  ", "name", 128, strip=True) == "q" * 128


def test_text_avatar_is_limited() -> None:
    assert check_avatar_value("🦊") == "🦊"
    assert check_avatar_value("preset:fox") == "preset:fox"
    with pytest.raises(AvatarInvalid):
        check_avatar_value("x" * (AVATAR_TEXT_MAX + 1))


# --- Solo / 平台 -------------------------------------------------------------


def _service() -> ControlPlaneService:
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True)

    @event.listens_for(engine, "connect")
    def _fk(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    return ControlPlaneService(ControlStore(engine=engine), NodeTokenSigner(Ed25519PrivateKey.generate()), Settings(),
                               node_access_ttl_seconds=600, node_admin_ttl_seconds=120)


@pytest.mark.parametrize("username", ["张三", "a" * 65, "has space", "a@b.com"])
def test_new_username_must_be_a_safe_directory_name(username: str) -> None:
    with pytest.raises(ValidationError):
        _service().create_user(username=username, password="password123")


def test_valid_username_still_creates() -> None:
    user = _service().create_user(username="alice.b-1_x", password="password123")["user"]
    assert user["username"] == "alice.b-1_x"


def test_node_name_and_url_lengths_are_checked_before_writing() -> None:
    service = _service()
    with pytest.raises(ValidationError):
        service.create_node(name="n" * 129, public_url="https://node.example")
    with pytest.raises(ValidationError):
        service.create_node(name="node", public_url="https://node.example/" + "p" * 2048)


def test_model_override_is_validated_before_it_is_stored() -> None:
    service = _service()
    with pytest.raises(ControlPlaneError):
        service.set_model_override({"model_id": "bad id with spaces", "display_name": "x"})
    with pytest.raises(ControlPlaneError):
        service.set_model_override({"model_id": "claude-x", "context_window": 0})
    with pytest.raises(ControlPlaneError):
        service.set_model_override({"model_id": "claude-x", "display_name": "d" * 129})
    # 坏值没进表：不然之后每次同步覆盖表都会失败
    assert service.store.model_override_map() == {}


def test_workspace_name_is_checked_before_the_directory_is_created() -> None:
    class _NoDisk(WorkspaceMixin):
        def ensure_personal_root(self, operator):  # noqa: ANN001
            raise AssertionError("must not touch the disk for an invalid name")

    operator = Operator(id="op", name="alice", display_name="Alice", personal_root="/tmp/x", created_at="t")
    with pytest.raises(ValueError):
        _NoDisk().create_workspace(operator, "w" * (WORKSPACE_NAME_MAX + 1))
    with pytest.raises(ValueError):
        _NoDisk().create_workspace(operator, "汉" * 86)  # 128 字以内但超过 255 字节


def test_ssh_host_alias_rejects_bang_like_the_desktop() -> None:
    with pytest.raises(FsError):
        _validate_ssh_host("prod!", "10.0.0.1", 22, "root")
    _validate_ssh_host("prod-1", "10.0.0.1", 22, "root")


def test_release_notice_limits_leave_room_for_real_notices() -> None:
    real = {"zh-CN": {"intro": "i" * 326, "topics": [{"title": "t" * 352, "text": "x" * 404}]}}
    client_release._check_notice_limits(real)
    with pytest.raises(ClientReleaseError):
        client_release._check_notice_limits({"zh-CN": {"topics": [{"title": "t" * 1001}]}})
    with pytest.raises(ClientReleaseError):
        client_release._check_notice_limits({"en-US": {"topics": [{"title": "t", "contributors": ["c" * 65]}]}})


def test_feedback_description_keeps_the_whole_body_after_the_header() -> None:
    operator = Operator(id="op", name="u1", display_name="marcus", personal_root="/tmp/m", created_at="t")
    body = "b" * (DESC_MAX - 10) + "ENV-BLOCK"
    text = _build_description(operator=operator, public_name="Marcus", body=body, issue_type="bug")
    assert text.startswith("**Kwork operator**")
    assert text.endswith("ENV-BLOCK")  # 抬头不挤掉正文末尾的环境信息块
