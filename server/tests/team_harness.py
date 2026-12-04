"""Team 模式单测地基：只挂 Team 路由的 FastAPI app + SQLite 内存控制面库。

用法::

    from team_harness import TeamHarness

    h = TeamHarness()
    alice = h.add_user("alice")             # {"id", "username", "token", "headers"}
    r = h.client.post("/team/v1/spaces", json={...}, headers=alice["headers"])
    node = h.add_node("node-a")             # {"id", "credential", "headers"}
    h.node_calls                            # 记录的 CP→节点调用 [(node_id, method, params)]
    h.run_jobs()                            # 立即跑一轮后台任务
    h.events_for(alice, "issue:")           # 事务提交后推给在线连接的事件（内存推送，没有事件表）
"""

from __future__ import annotations

import tempfile
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.pool import StaticPool

from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_cp.control_store import ControlStore
from awb_cp.service import ControlPlaneService
from awb_cp.team import mount_team
from awb_cp.team.core import TeamContext, user_space_ids


def sqlite_control_store() -> ControlStore:
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True
    )

    @event.listens_for(engine, "connect")
    def _fk(dbapi_connection, _record) -> None:  # noqa: ANN001
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    return ControlStore(engine=engine)


class TeamHarness:
    def __init__(self, *, node_handler: Any = None, store: ControlStore | None = None) -> None:
        """``store`` 默认 SQLite 内存库；要测 MySQL 行锁、隔离级别时传真 MySQL 的 ControlStore。"""
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name)
        self.settings = Settings(data_dir=self.data_dir)
        self.store = store or sqlite_control_store()
        self.signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        self.service = ControlPlaneService(
            self.store, self.signer, self.settings, node_access_ttl_seconds=3600, node_admin_ttl_seconds=120
        )
        self.node_calls: list[tuple[str, str, dict[str, Any]]] = []
        #: 测试可替换：(node_id, method, params) -> result
        self.node_handler = node_handler or self.default_node_handler
        self.pushed: list[tuple[str, dict[str, Any]]] = []
        self.ctx = TeamContext(
            store=self.store,
            settings=self.settings,
            signer=self.signer,
            service=self.service,
            node_call=self._node_call,
            push_projection=lambda node_id, user: self.pushed.append((node_id, user)) or {"ok": True},
        )
        #: 事务提交后投递给事件中枢的全部事件（按提交顺序）；回滚的事务不会出现在这里
        self.delivered: list[dict[str, Any]] = []
        deliver = self.ctx.hub.deliver

        def record_and_deliver(events: list[dict[str, Any]]) -> None:
            self.delivered.extend(events)
            deliver(events)

        self.ctx.hub.deliver = record_and_deliver  # type: ignore[method-assign]
        self.app = FastAPI()
        mount_team(self.app, self.ctx, start_jobs=False)
        self.client = TestClient(self.app)
        self.default_node = self.add_node("node-default")
        self.dispatched_runs: dict[str, dict[str, Any]] = {}

    def start_dispatch(self, dispatch: dict[str, Any], details: dict[str, Any]) -> dict[str, Any]:
        path = f"/team/node/v1/runs/{dispatch['run_id']}"
        receipt = {"run_token": dispatch["run_token"]}
        headers = self.default_node["headers"]
        claimed = self.client.post(path + "/claim", json=receipt, headers=headers)
        assert claimed.status_code == 200 and claimed.json()["result"]["accepted"], claimed.text
        response = self.client.post(path + "/start", json={**details, **receipt}, headers=headers)
        assert response.status_code == 200, response.text
        return response.json()["result"]

    @staticmethod
    def default_node_handler(node_id: str, method: str, params: dict[str, Any]) -> Any:
        if method == "team_models":
            extra = "gpt-x" if params["engine"] == "codex" else "claude-x"
            return {"models": [{"id": model} for model in ("m", "m1", "m2", "model", extra)]}
        if method == "team_ssh_host_test":
            return {"ok": True, "fingerprint": "A" * 43 + "="}
        return {"ok": True}

    def _node_call(self, node_id: str, method: str, params: dict[str, Any], timeout: float = 30) -> Any:
        self.node_calls.append((node_id, method, params))
        return self.node_handler(node_id, method, params)

    def add_node(self, name: str) -> dict[str, Any]:
        created = self.service.create_node(name=name, public_url=f"http://{name}.test")
        node_id = created["node"]["id"]
        credential = created.get("credential") or created.get("node_credential")
        if not credential:
            rotated = self.service.rotate_node_credential(node_id)
            credential = rotated.get("credential") or rotated.get("node_credential")
        return {
            "id": node_id,
            "credential": credential,
            "headers": {"Authorization": f"Bearer {credential}", "X-Node-Id": node_id},
        }

    def add_user(self, username: str, *, node: dict[str, Any] | None = None) -> dict[str, Any]:
        user = self.store.create_user(username=username, password="pw-" + username, display_name=username.title())
        self.store.assign_user(user["id"], (node or self.default_node)["id"])
        token = self.token_for(user["id"])
        return {**user, "token": token, "headers": {"Authorization": f"Bearer {token}"}}

    def token_for(self, user_id: str) -> str:
        user = self.store.get_user(user_id)
        assert user is not None
        assignment = self.store.get_user_assignment(user_id)
        token, _ = self.signer.issue_access_token(
            user_id=user_id,
            node_id=assignment["node_id"] if assignment else "node",
            ttl_seconds=3600,
            assignment_revision=int(assignment["revision"]) if assignment else 1,
            session_epoch=int(user.get("session_epoch") or 1),
        )
        return token

    def events_for(self, user: dict[str, Any], prefix: str = "", *, type_: str | None = None) -> list[dict[str, Any]]:
        """``user`` 此刻会收到的事件：发给本人的，加上 ``user`` 现在所在团队空间的全体事件。"""
        with self.ctx.session() as session:
            spaces = set(user_space_ids(session, user["id"]))
        return [
            e for e in self.delivered
            if (e["user_id"] == user["id"] or (not e["user_id"] and e["space_id"] in spaces))
            and e["type"].startswith(prefix) and (type_ is None or e["type"] == type_)
        ]

    def run_jobs(self) -> None:
        self.ctx.jobs.run_due(force=True)

    def close(self) -> None:
        self.tmp.cleanup()
