"""W-1192. Real employee engines relay tool calls to a device-scoped desktop peer."""

from __future__ import annotations

import secrets

import pytest

from lab import CP_URL, Cp, Node, fake, http
from test_team_tools import ENGINES, must, team_space, wait_run


@pytest.mark.case("W-1192")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_host_tools_reach_only_originating_device(cp: Cp, me: Node, engine: str) -> None:
    device = {"X-Kwork-Host-Device": secrets.token_hex(32)}
    other_device = {"X-Kwork-Host-Device": secrets.token_hex(32)}
    exchange = b"\x00\x80\x01\xff Kwork"
    host_file = "acc-originating-device.txt"
    server_file = "acc-employee-transfer.bin"
    host_steps = [
        {"tool": "host_exec", "input": {"command": "echo acc-host"}},
        {"tool": "host_download", "input": {"hostPath": host_file, "serverPath": server_file}},
        {"tool": "host_upload", "input": {"hostPath": host_file, "serverPath": server_file}},
        {"text": "completed desktop exchange"},
    ]
    names = {step["tool"] for step in host_steps if "tool" in step}
    tools = {"tools": [{"name": name, "description": f"Lab desktop implementation of {name}",
                        "inputSchema": {"type": "object"}} for name in sorted(names)]}
    base = f"{CP_URL}/team/v1/desktop-host"

    with team_space(cp, me, engine, fake=True) as (sid, employee):
        # Register this desktop before starting the run. A second logged-in desktop uses another key.
        assert must(http("POST", f"{base}/poll", token=me.token, headers=device), "连接发起设备") is None

        issue = must(http("POST", f"{CP_URL}/team/v1/spaces/{sid}/issues", token=me.token, headers=device, json_body={
            "title": "acc-employee-desktop-host",
            "assignee_type": "employee",
            "assignee_id": employee["id"],
            "description": fake(*host_steps),
        }), "派发员工")
        seen = []
        while len(seen) < len(names):
            request = must(http("POST", f"{base}/poll", token=me.token, headers=device, timeout=24), "读取发起设备请求")
            assert request is not None, seen
            id_ = request["id"]
            if request["method"] == "tools/list":
                result = tools
            else:
                assert request["method"] == "tools/call"
                name = request["params"]["name"]
                seen.append(name)
                wrong = http("POST", f"{base}/{id_}/prepare", token=me.token, headers=other_device)
                assert wrong.status == 404, wrong.body
                permission = must(http("POST", f"{base}/{id_}/prepare", token=me.token, headers=device), "发起设备准备调用")
                if name == "host_exec":
                    assert permission is None
                else:
                    url = f'{permission["url"].rstrip("/")}/fs/desktop-host/file'
                    token = permission["token"]
                    if name == "host_download":
                        assert http("GET", url, token=token).status == 403
                        written = http("POST", url, data=exchange, token=token)
                        assert must(written, "写入员工工位")["size"] == len(exchange)
                        assert http("POST", url, data=exchange, token=token).status == 403
                    else:
                        assert http("POST", url, data=exchange, token=token).status == 403
                        received = http("GET", url, token=token)
                        assert received.status == 200 and received.body == exchange
                        assert http("GET", url, token=token).status == 403
                result = {"content": [{"type": "text", "text": "acc-host-confirmed"}]}
            must(http("POST", f"{base}/{id_}/result", token=me.token, headers=device,
                      json_body={"result": result}), "返回工具结果")
        assert seen == ["host_exec", "host_download", "host_upload"]
        final = wait_run(me, issue["id"], timeout=45)
        assert final["status"] == "completed", final
