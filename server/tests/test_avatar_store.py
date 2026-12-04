"""头像存对象存储：列里是 ``avatar:<sha256>``，ORM 读写仍是 data URL。"""

from __future__ import annotations

import base64
import hashlib

import pytest
from sqlalchemy import Text, insert, select, type_coerce

from awb_cp import avatar_store, models as m
from awb_cp.avatar_store import migrate_legacy_avatars
from awb_cp.team import models as tm
from team_harness import sqlite_control_store

PNG = b"\x89PNG\r\n\x1a\n" + b"avatar-bytes"
SHA = hashlib.sha256(PNG).hexdigest()
_TS = {"created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"}
DATA_URL = "data:image/png;base64," + base64.b64encode(PNG).decode()


@pytest.fixture(autouse=True)
def _clear_cache():
    avatar_store._load.cache_clear()
    avatar_store._reported_lost.clear()
    yield
    avatar_store._load.cache_clear()
    avatar_store._reported_lost.clear()


@pytest.fixture
def store():
    return sqlite_control_store()


def _user(uid: str, avatar: str | None, *, raw: bool = False) -> dict:
    row = {"id": uid, "username": uid, "display_name": uid, "password_hash": "x", **_TS}
    row["avatar"] = type_coerce(avatar, Text) if raw else avatar
    return row


def _squad(sid: str, avatar: str, *, raw: bool = False) -> dict:
    return {
        "id": sid, "space_id": "sp", "name": sid, "leader_id": "l", "creator_id": "c", **_TS,
        "avatar": type_coerce(avatar, Text) if raw else avatar,
    }


def _raw(store, model, pk: str) -> str | None:
    with store._session() as s:
        return s.execute(
            select(type_coerce(model.avatar, Text)).where(next(iter(model.__table__.primary_key.columns)) == pk)
        ).scalar_one()


def _orm(store, model, pk: str) -> str | None:
    with store._session() as s:
        return s.get(model, pk).avatar


def test_data_url_goes_to_object_store(store, object_store):
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", DATA_URL)))
    assert object_store.objects[f"avatars/{SHA}"][:2] == (PNG, "image/png")
    assert _raw(store, m.User, "u1") == f"avatar:{SHA}"
    assert _orm(store, m.User, "u1") == DATA_URL


def test_same_image_twice_one_object(store, object_store):
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", DATA_URL)))
        s.execute(insert(m.User).values(**_user("u2", DATA_URL)))
    assert list(object_store.objects) == [f"avatars/{SHA}"]


def test_orm_session_write(store, object_store):
    with store._session() as s:
        s.add(m.User(**_user("u1", None)))
    with store._session() as s:
        s.get(m.User, "u1").avatar = DATA_URL
    assert _raw(store, m.User, "u1") == f"avatar:{SHA}"
    assert _orm(store, m.User, "u1") == DATA_URL


def test_legacy_data_url_row_reads_back(store, object_store):
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", DATA_URL, raw=True)))
    assert _raw(store, m.User, "u1") == DATA_URL
    assert _orm(store, m.User, "u1") == DATA_URL
    assert not object_store.objects


@pytest.mark.parametrize("value", ["", None, "🦊", "plain"])
def test_passthrough_values(store, object_store, value):
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", value)))
    assert _raw(store, m.User, "u1") == value
    assert _orm(store, m.User, "u1") == value
    assert not object_store.objects


def test_missing_object_reads_empty_and_logs_once(store, object_store, caplog):
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", DATA_URL)))
    del object_store.objects[f"avatars/{SHA}"]
    avatar_store._load.cache_clear()
    assert _orm(store, m.User, "u1") == ""
    assert _orm(store, m.User, "u1") == ""
    assert caplog.text.count(f"avatar object lost from object storage: avatars/{SHA}") == 1
    assert _raw(store, m.User, "u1") == f"avatar:{SHA}"  # 引用不动，对象补回来就又能显示
    object_store.put_bytes(f"avatars/{SHA}", PNG, content_type="image/png")
    assert _orm(store, m.User, "u1") == DATA_URL


def test_rewrite_after_loss_reports_again(store, object_store, caplog):
    """补回之后又丢：还要再报一次。"""
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", DATA_URL)))
    del object_store.objects[f"avatars/{SHA}"]
    _orm(store, m.User, "u1")
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u2", DATA_URL)))  # 同一张图重新写入
    del object_store.objects[f"avatars/{SHA}"]
    avatar_store._load.cache_clear()
    _orm(store, m.User, "u1")
    assert caplog.text.count("avatar object lost from object storage") == 2


@pytest.mark.parametrize(("value", "lost"), [(DATA_URL, True), ("", False), (None, False), ("🦊", False)])
def test_is_lost_and_stored(store, object_store, value, lost):
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", value)))
    object_store.objects.pop(f"avatars/{SHA}", None)
    with store._session() as s:
        row = s.get(m.User, "u1")
        assert avatar_store.is_lost(s, row) is lost
        assert avatar_store.stored(s, row) == (f"avatar:{SHA}" if value == DATA_URL else value)


def test_migrate_legacy_avatars(store, object_store):
    bad = "data:image/svg+xml;base64,AAAA"
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", DATA_URL, raw=True)))
        s.execute(insert(m.User).values(**_user("u2", bad, raw=True)))
        s.execute(insert(m.User).values(**_user("u3", "🦊")))
        s.execute(insert(tm.TeamSquad).values(**_squad("q1", DATA_URL, raw=True)))
    assert migrate_legacy_avatars(store) == 2
    assert _raw(store, m.User, "u1") == f"avatar:{SHA}"
    assert _raw(store, tm.TeamSquad, "q1") == f"avatar:{SHA}"
    assert _raw(store, m.User, "u2") == bad
    assert _orm(store, m.User, "u1") == DATA_URL
    assert _orm(store, tm.TeamSquad, "q1") == DATA_URL
    assert list(object_store.objects) == [f"avatars/{SHA}"]
    assert migrate_legacy_avatars(store) == 0


def test_existing_ref_stored_verbatim(store, object_store):
    with store._session() as s:
        s.execute(insert(m.User).values(**_user("u1", f"avatar:{SHA}")))
    assert _raw(store, m.User, "u1") == f"avatar:{SHA}"
    assert not object_store.objects
