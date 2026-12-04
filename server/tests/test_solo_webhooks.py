from __future__ import annotations

import hmac
import json
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from awb_common.config import Settings
from awb_cp.app import create_control_plane_app
from awb_cp import solo_webhooks
from test_control_plane import sqlite_control_store


@pytest.fixture
def hooks(tmp_path, monkeypatch):
    store = sqlite_control_store()
    monkeypatch.setattr("awb_cp.control_store.ControlStore", lambda *_args, **_kwargs: store)
    settings = Settings(role="control-plane", data_dir=tmp_path, admin_token="test-admin",
                        control_signing_key_path=tmp_path / "signing.key")
    app = create_control_plane_app(settings)
    signer = app.state.control_plane.signer
    clock = [1_800_000_000_000]
    monkeypatch.setattr(solo_webhooks, "now_ms", lambda: clock[0])

    def auth(username):
        user = store.create_user(username=username, password="test-not-a-real-password", display_name=username)
        token, _ = signer.issue_access_token(user_id=user["id"], node_id="node-test", ttl_seconds=600)
        return {"Authorization": f"Bearer {token}"}

    return TestClient(app), auth("alice"), auth("bob"), clock


def signed(client, hook, event, *, extra=None, wrong_secret=False):
    body = json.dumps(event).encode()
    key = "wrong" if wrong_secret else hook["secret"]
    headers = {"X-Hub-Signature-256": "sha256=" + hmac.digest(key.encode(), body, "sha256").hex()}
    return client.post(hook["path"], content=body, headers={**headers, **(extra or {})})


def test_signed_delivery_is_filtered_deduplicated_coalesced_and_linked_to_the_run(hooks):
    client, owner, other, clock = hooks
    prefix = "/me/solo-webhooks/" + "a" * 64
    config = {"id": str(uuid4()), "connection_id": str(uuid4()), "revision": 1, "source": "generic", "events": ["build.completed"], "enabled": True}
    resource = prefix + "/schedules/" + config["id"]
    result = client.post(prefix + "/connect", headers=owner, json={**config, "rotate": False})
    assert result.status_code == 200, result.text
    hook = result.json()["result"]
    assert client.get(resource, headers=other).json()["result"] is None
    assert client.get(resource.replace("a" * 64, "b" * 64), headers=owner).json()["result"] is None

    one = {"id": "acc-one", "event": "build", "action": "completed", "private_payload": "not stored"}
    assert signed(client, hook, one, wrong_secret=True).status_code == 401
    assert signed(client, hook, {**one, "id": "acc-ignore", "action": "queued"}).json()["status"] == "ignored"
    assert signed(client, hook, one).json()["status"] == "queued"
    assert signed(client, hook, one).json()["status"] == "duplicate"
    assert signed(client, hook, {**one, "id": "acc-two"}).json()["status"] == "queued"
    status = client.get(resource, headers=owner).json()["result"]
    assert "secret" not in status and "private_payload" not in json.dumps(status)
    assert len(status["deliveries"]) == 3
    assert client.post(prefix + "/poll", headers=owner, json={"schedules": [config]}).json()["result"]["ready"] == []

    clock[0] += solo_webhooks.COALESCE_MS
    poll = client.post(prefix + "/poll", headers=owner, json={"schedules": [config]})
    assert poll.json()["result"]["ready"] == [
        {"schedule_id": config["id"], "revision": 1, "connection_id": config["connection_id"]},
    ]
    run = {"revision": 1, "run_id": str(uuid4()), "connection_id": config["connection_id"]}
    assert client.post(resource + "/claim", headers=other, json=run).json()["result"] == {"claimed": False}
    assert client.post(resource + "/claim", headers=owner, json=run).json()["result"] == {"claimed": True}
    assert client.post(resource + "/claim", headers=owner, json=run).json()["result"] == {"claimed": True}
    assert client.post(resource + "/claim", headers=owner, json={**run, "run_id": str(uuid4())}).json()["result"] == {"claimed": False}
    assert client.post(resource + "/finish", headers=owner, json={**run, "state": "deferred"}).status_code == 200
    assert client.post(prefix + "/poll", headers=owner, json={"schedules": [config]}).json()["result"]["ready"] == []
    clock[0] += solo_webhooks.DEFER_MS
    run = {**run, "run_id": str(uuid4())}
    assert client.post(resource + "/claim", headers=owner, json=run).json()["result"] == {"claimed": True}
    assert client.post(resource + "/finish", headers=owner, json={**run, "state": "success"}).status_code == 200
    rows = client.get(resource, headers=owner).json()["result"]["deliveries"]
    assert sum(row["state"] == "success" and row["run_id"] == run["run_id"] for row in rows) == 2
    assert signed(client, hook, {**one, "id": "acc-cooldown"}).json()["status"] == "queued"
    clock[0] += solo_webhooks.COALESCE_MS
    assert client.post(prefix + "/poll", headers=owner, json={"schedules": [config]}).json()["result"]["ready"] == []


def test_pause_resume_and_rotation_do_not_run_stale_github_events(hooks):
    client, auth, _, clock = hooks
    prefix = "/me/solo-webhooks/" + "c" * 64
    config = {"id": str(uuid4()), "connection_id": str(uuid4()), "revision": 1, "source": "github", "events": ["pull_request.closed"], "enabled": True}
    resource = prefix + "/schedules/" + config["id"]
    hook = client.post(prefix + "/connect", headers=auth, json={**config, "rotate": False}).json()["result"]

    def github(connection, label):
        return signed(client, connection, {"action": "closed", "title": "untrusted"},
                      extra={"X-GitHub-Delivery": label, "X-GitHub-Event": "pull_request"})

    ping = signed(client, hook, {"zen": "test"}, extra={
        "X-GitHub-Delivery": "acc-ping", "X-GitHub-Event": "ping",
    })
    assert ping.status_code == 200 and ping.json() == {"status": "ping"}
    assert client.get(resource, headers=auth).json()["result"]["deliveries"] == []
    assert github(hook, "acc-before-pause").json()["status"] == "queued"
    paused = {**config, "revision": 2, "enabled": False}
    assert client.post(prefix + "/poll", headers=auth, json={"schedules": [paused]}).status_code == 200
    assert github(hook, "acc-during-pause").json()["status"] == "ignored"
    clock[0] += solo_webhooks.COALESCE_MS
    resumed = {**config, "revision": 3}
    assert client.post(prefix + "/poll", headers=auth, json={"schedules": [resumed]}).json()["result"]["ready"] == []
    assert client.post(prefix + "/poll", headers=auth, json={"schedules": [paused]}).json()["result"]["ready"] == []
    rotated = client.post(prefix + "/connect", headers=auth, json={**resumed, "rotate": True}).json()["result"]
    assert rotated["path"] != hook["path"] and rotated["secret"] != hook["secret"]
    assert github(hook, "acc-old-url").status_code == 404
    assert github(rotated, "acc-new-url").json()["status"] == "queued"
    reenabled = {**resumed, "connection_id": str(uuid4()), "revision": 1}
    # The desktop turned Webhook off and back on while offline. Connecting must
    # retire the old URL even though the server never saw the intervening edit.
    restored = client.post(prefix + "/connect", headers=auth, json={**reenabled, "rotate": False}).json()["result"]
    assert github(rotated, "acc-not-connected").status_code == 404
    assert restored["deliveries"] == []
    assert github(restored, "acc-new-connection").json()["status"] == "queued"
    assert client.delete(resource, headers=auth).status_code == 200
    assert github(restored, "acc-after-disconnect").status_code == 404
    assert client.get(resource, headers=auth).json()["result"] is None
