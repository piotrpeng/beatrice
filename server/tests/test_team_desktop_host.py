"""The originating desktop, account, and live run scope the host tool relay."""

import asyncio

from httpx2 import ASGITransport, AsyncClient

from awb_cp.team import desktop_host, models as tm
from team_harness import TeamHarness
from test_team_runs import poll, setup
from test_team_solo_tools import SoloEnv

PREFIX = "/team/v1/desktop-host"
DEVICE = "a" * 64
OTHER = "b" * 64
HEADER = "X-Kwork-Host-Device"


def test_solo_tool_propagates_only_the_device_signed_at_issuance():
    env = SoloEnv()
    token = env.h.client.post("/team/v1/me/solo-token", json={"session_id": "device-test"},
                              headers={**env.alice["headers"], HEADER: DEVICE}).json()["result"]["token"]
    created = env.ok(token, "issue_create", {"title": "from desktop", "assignee": "Eve"})
    with env.h.ctx.session() as session:
        run = session.query(tm.TeamRun).filter_by(issue_id=created["id"]).one()
        assert desktop_host.bound_device(run) == desktop_host.sha256_hex(DEVICE)


def test_same_account_cannot_prepare_on_another_device_and_file_ticket_is_scoped():
    h = TeamHarness()
    x = setup(h)
    initiator = {**x.bob["headers"], HEADER: DEVICE}
    other_login = {**x.bob["headers"], HEADER: OTHER}
    employee_owner = {**x.alice["headers"], HEADER: DEVICE}
    queued = h.client.post("/team/v1/issues/tis/rerun", headers=initiator)
    assert queued.status_code == 200, queued.text
    run = poll(h)[0]["run"]
    assert run["builtin_tools"]["host"] is True
    h.start_dispatch(run, {})

    async def exercise():
        async with AsyncClient(transport=ASGITransport(app=h.app), base_url="http://test") as client:
            body = {"token": run["run_token"], "method": "tools/call", "params": {
                "name": "host_upload", "arguments": {"serverPath": "example.txt", "hostPath": "C:/tmp/example.txt"},
            }}
            offline = await client.post("/team/node/v1/desktop-host", headers=h.default_node["headers"], json=body)
            assert offline.json()["code"] == "host_device_offline"
            waiting = asyncio.create_task(client.post(f"{PREFIX}/poll", headers=initiator))
            offer = asyncio.create_task(client.post("/team/node/v1/desktop-host", headers=h.default_node["headers"], json=body))
            try:
                delivery = await asyncio.wait_for(waiting, 5)
                call = delivery.json()["result"]
                assert call["runId"] == run["run_id"]
                path = f'{PREFIX}/{call["id"]}'
                for headers in (other_login, employee_owner):
                    forbidden = await client.post(f"{path}/prepare", headers=headers)
                    assert forbidden.status_code == 404
                early = await client.post(f"{path}/result", headers=initiator, json={"result": {"content": []}})
                assert early.json()["code"] == "host_call_not_prepared"
                with h.ctx.session() as session:
                    session.get(tm.TeamEmployee, x.emp).host_enabled = False
                disabled = await client.post(f"{path}/prepare", headers=initiator)
                assert disabled.json()["code"] == "host_employee_disabled"
                with h.ctx.session() as session:
                    session.get(tm.TeamEmployee, x.emp).host_enabled = True
                prepared = await client.post(f"{path}/prepare", headers=initiator)
                assert prepared.status_code == 200, prepared.text
                ticket = prepared.json()["result"]["token"]
                claims = h.signer.verifier.verify_desktop_host_file_token(ticket, node_id=h.default_node["id"], mode="read")
                assert (claims["sub"], claims["path"], claims["run_id"]) == (x.emp, "example.txt", run["run_id"])
                assert (await client.post(f"{path}/prepare", headers=initiator)).status_code == 403
                done = await client.post(f"{path}/result", headers=initiator, json={"result": {"content": []}})
                assert done.status_code == 200, done.text
                assert (await offer).json()["result"] == {"content": []}
            finally:
                for task in (waiting, offer):
                    if not task.done():
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)

    asyncio.run(exercise())
