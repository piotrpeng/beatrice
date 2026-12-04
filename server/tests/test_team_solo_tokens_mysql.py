from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from awb_common.node_tokens import NodeTokenSigner
from awb_cp.control_store import ControlStore
from awb_cp.models import User
from awb_cp.team import models as tm, solo_tokens
from awb_cp.team.core import TeamContext, sha256_hex
from test_mysql_util import mysql_from_env, unique_db_name


@pytest.fixture
def solo_api():
    store = ControlStore(mysql_from_env())
    signer = NodeTokenSigner(Ed25519PrivateKey.generate())
    ctx = TeamContext(store=store, signer=signer, settings=None, service=None, node_call=None)
    router = APIRouter(prefix="/team")
    solo_tokens.register(router, ctx)
    app = FastAPI()
    app.include_router(router)
    users = {}
    try:
        for _ in range(2):
            user = store.create_user(username=unique_db_name("acc"), password="example")["id"]
            token, _ = signer.issue_access_token(user_id=user, node_id="node", ttl_seconds=3600,
                                                 assignment_revision=1, session_epoch=1)
            users[user] = {"Authorization": f"Bearer {token}"}
        with TestClient(app) as client:
            def issue(user, name):
                response = client.post("/team/v1/me/solo-token", json={"session_id": name}, headers=users[user])
                assert response.status_code == 200, response.text
                return sha256_hex(response.json()["result"]["token"])

            yield store, list(users), issue
    finally:
        with store._session() as session:
            session.execute(delete(tm.TeamSoloToken).where(tm.TeamSoloToken.user_id.in_(users)))
            session.execute(delete(User).where(User.id.in_(users)))
        store.engine.dispose()


def test_concurrent_solo_sessions_can_rotate_their_tokens(solo_api) -> None:
    store, users, issue = solo_api
    callers = [(user, name) for user in users for name in ("one", "one", "two")]
    gate = Barrier(len(callers), timeout=30)

    def rotate(caller):
        gate.wait()
        return issue(*caller)

    with ThreadPoolExecutor(max_workers=len(callers)) as pool:
        for _ in range(4):
            results = list(pool.map(rotate, callers))
    with Session(store.engine) as session:
        tokens = tm.TeamSoloToken
        rows = session.execute(select(tokens.user_id, tokens.session_id, tokens.token_hash)
                               .where(tokens.user_id.in_(users))).all()
        assert {(user, name) for user, name, _ in rows} == set(callers)
        assert len(rows) == len(set(callers))
        for user, name, token_hash in rows:
            assert token_hash in {result for caller, result in zip(callers, results) if caller == (user, name)}


def test_reissue_with_an_existing_read_view_uses_current_token(solo_api) -> None:
    store, users, issue = solo_api
    user = users[0]
    first = issue(user, "s")
    with Session(store.engine) as session, session.begin():
        session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
        assert session.get(tm.TeamSoloToken, first)
        second = issue(user, "s")
        assert second != first
        third = sha256_hex(solo_tokens.issue_token(session, user, "s"))
    with Session(store.engine) as session:
        assert session.scalars(select(tm.TeamSoloToken.token_hash).where(tm.TeamSoloToken.user_id == user)).all() == [third]
