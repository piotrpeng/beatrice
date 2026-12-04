"""Team · 聊天工具渠道（ADR-0043）：W-1152 ~ W-1155、W-1161 ~ W-1164。

钉钉、泛微由管理端「聊天工具渠道」开关打开（用例经管理端接口打开，收尾还原）。
lab 的控制面配了 AWB_CHANNEL_TEST=1，另有一个测试渠道，用公开入口 ``/team/hooks/channel-test/{连接}`` 塞入站消息、读机器人发出去的消息，
走完绑定 → 消息进对话 → 数字员工跑完 → 结果发回的整条链路。
泛微（W-1161 ~ W-1164）由用例自己扮演 E10：往 ``/team/hooks/weaver/callback`` 发机器人回调，在后台线程里扮演桥接插件长轮询取指令、回结果。
钉钉要真的钉钉企业应用，不写端到端，由 ``server/tests/test_team_channel_adapters.py`` 覆盖。只经控制面对外接口。
"""

from __future__ import annotations

import base64
import json
import re
import threading
import time
from contextlib import contextmanager
from typing import Any, Iterator

import pytest

from lab import ASSIGNED_ISSUE, CP_URL, PASSWORD, USER, Cp, Node, acc_name, fake, http
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_tools import ENGINES, RUN_TIMEOUT, team_space

SECRET = "acc-test-channel-secret"
BRIDGE_TOKEN = "acc-weaver-bridge-token-0001"


@contextmanager
def platforms(cp: Cp, **switches: bool) -> Iterator[str | None]:
    """临时改管理端的平台开关，收尾还原成原来的样子。打开泛微时还没有桥接令牌就临时配一个，返回它（收尾清掉）。"""
    before = cp.must("admin_channel_settings_get")
    patch: dict[str, Any] = dict(switches)
    own_token = bool(switches.get("weaver")) and not before["weaver_bridge_token_configured"]
    if own_token:
        patch["weaver_bridge_token"] = BRIDGE_TOKEN
    try:
        cp.must("admin_channel_settings_set", patch)
        yield BRIDGE_TOKEN if own_token else None
    finally:
        restore: dict[str, Any] = {"dingtalk": before["dingtalk"], "weaver": before["weaver"]}
        if own_token:
            restore["weaver_bridge_token"] = ""
        cp.must("admin_channel_settings_set", restore)


def connect_test(node: Node, emp: dict[str, Any]) -> str:
    return must(team("POST", f"/employees/{emp['id']}/channels", node,
                     {"channel_type": "test", "config": {"secret": SECRET}}), "连测试渠道")["id"]


def inbound(inst: str, text: str, *, sender: str = "acc-u1", chat: str = "acc-c1", chat_type: str = "p2p",
            addressed: bool = False, mid: str | None = None) -> dict[str, Any]:
    r = http("POST", f"{CP_URL}/team/hooks/channel-test/{inst}/inbound", headers={"X-Channel-Test-Secret": SECRET},
             json_body={"message_id": mid or acc_name("m"), "chat_id": chat, "chat_type": chat_type,
                        "sender_id": sender, "text": text, "addressed_to_bot": addressed})
    assert r.ok, f"塞入站消息失败: {r.status} {r.body!r:.400}"
    return r.result


def outbox(inst: str) -> list[dict[str, Any]]:
    r = http("GET", f"{CP_URL}/team/hooks/channel-test/{inst}/outbox", headers={"X-Channel-Test-Secret": SECRET})
    assert r.ok, f"读发件箱失败: {r.status} {r.body!r:.400}"
    return r.result


def bind_marcus(inst: str, sender: str = "acc-u1") -> None:
    res = inbound(inst, "你好", sender=sender)
    assert res["outcome"] == "needs_binding", res
    link = outbox(inst)[-1]["text"]
    url = re.search(r"(http\S+/team/channel-bind\?token=[\w-]+)", link).group(1)  # 链接在 Markdown 的 [..](..) 里
    page = http("GET", url)
    assert page.status == 200, page.status
    token = url.split("token=", 1)[1]
    r = http("POST", f"{CP_URL}/team/channel-bind", json_body={"token": token, "username": USER, "password": PASSWORD})
    assert r.ok, f"绑定失败: {r.status} {r.body!r:.300}"


@pytest.mark.case("W-1152")
def test_connection_management(cp: Cp, me: Node) -> None:
    with platforms(cp, dingtalk=True, weaver=True), space_with_employees(cp, me) as (sid, made):
        cfg = must(team("GET", "/channels/config", me), "读渠道开关")
        assert cfg["enabled"] is True and [t["type"] for t in cfg["types"]] == ["dingtalk", "weaver"], cfg
        emp, other = new_employee(me, sid, made), new_employee(me, sid, made)
        path = f"/employees/{emp['id']}/channels"
        r = team("POST", path, me, {"channel_type": "weaver", "config": {"robot_token": "t", "callback_secret": "short"}})
        assert (r.status, r.body.get("code")) == (400, "team_channel_field_invalid"), r.body
        # 钉钉连接时当场换一次令牌（Multica 同）：假的 AppKey / AppSecret 直接被拒，什么都不存
        ding = {"channel_type": "dingtalk", "config": {"app_key": acc_name("ak"), "app_secret": "acc-sk-plain"}}
        r = team("POST", path, me, ding)
        assert (r.status, r.body.get("code")) == (400, "team_channel_credentials_invalid"), r.body
        assert must(team("GET", path, me), "列员工连接") == []
        secret = acc_name("cb-secret")
        weaver = {"channel_type": "weaver", "config": {"robot_token": "acc-rt", "callback_secret": secret}}
        view = must(team("POST", path, me, weaver), "连泛微")
        assert view["config"] == {} and view["bot_name"] == "", view
        assert team("POST", path, me, weaver).body.get("code") == "team_channel_already_connected"
        r = team("POST", f"/employees/{other['id']}/channels", me, weaver)
        assert r.body.get("code") == "team_channel_app_in_use", r.body
        listed = must(team("GET", f"/spaces/{sid}/channels", me), "列空间连接")
        assert [c["channel_type"] for c in listed] == ["weaver"]
        assert "acc-rt" not in str(listed) and secret not in str(listed)
        must(team("DELETE", f"/channels/{view['id']}", me), "断开泛微")
        assert must(team("GET", path, me), "列员工连接") == []
        must(team("POST", f"/employees/{other['id']}/channels", me, weaver), "另一名员工改用这个回调密钥")


@pytest.mark.case("W-1153")
def test_inbound_pipeline_binding_commands_and_group(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        inst = connect_test(me, emp)
        bind_marcus(inst)
        res = inbound(inst, "acc 第一条", mid="acc-dup-1")
        assert res["outcome"] == "ingested" and res["run_id"], res
        assert inbound(inst, "acc 第一条", mid="acc-dup-1")["drop_reason"] == "duplicate"
        chat = must(team("GET", f"/chats/{res['chat_id']}/messages?limit=50", me), "读对话")["messages"]
        assert [m["content"] for m in chat if m["role"] == "user"] == ["acc 第一条"]

        started = inbound(inst, "/new")
        assert started["outcome"] == "chat_started" and started["chat_id"] != res["chat_id"], started
        assert inbound(inst, "/clear")["outcome"] == "fresh_pending"
        assert inbound(inst, "/issue")["outcome"] == "issue_usage"
        title = acc_name("issue")
        made_issue = inbound(inst, f"/issue {title}\nacc 描述")
        assert made_issue["issue_identifier"], made_issue
        # 编号是打开这个任务的桌面深链
        assert outbox(inst)[-1]["text"].startswith(
            f"✅ 已创建任务 [{made_issue['issue_identifier']}](kwork://team/{sid}/issues/"), outbox(inst)[-1]["text"]
        issues = must(team("GET", f"/spaces/{sid}/issues?limit=50", me), "列任务")["issues"]
        hit = next(i for i in issues if i["title"] == title)
        assert (hit["assignee_type"], hit["assignee_id"]) == ("employee", emp["id"]), hit

        assert inbound(inst, "群里闲聊", chat="acc-g1", chat_type="group")["drop_reason"] == "not_addressed"
        grp = inbound(inst, "群里叫你", chat="acc-g1", chat_type="group", addressed=True)
        assert grp["outcome"] == "ingested", grp
        view = must(team("GET", f"/chats/{grp['chat_id']}", me), "读群对话")
        assert view["user_id"] == str(me.login["user"]["id"])  # 群会话归连接机器人的人
        msgs = must(team("GET", f"/chats/{grp['chat_id']}/messages?limit=50", me), "读群对话消息")["messages"]
        assert msgs[0]["content"].endswith("：群里叫你"), msgs[0]

        must(team("DELETE", f"/channels/{inst}", me), "断开")
        assert inbound(inst, "断开后")["drop_reason"] == "revoked_installation"


@pytest.mark.case("W-1154")
@pytest.mark.parametrize("engine", ENGINES)
def test_run_result_goes_back_to_platform(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        inst = connect_test(me, emp)
        bind_marcus(inst)
        res = inbound(inst, fake({"text": "acc-pong"}), mid="acc-ask-1")
        assert res["outcome"] == "ingested", res
        deadline, sent = time.time() + RUN_TIMEOUT, []
        while time.time() < deadline:
            sent = [m for m in outbox(inst) if m["reply_to"] == "acc-ask-1"]
            if sent:
                break
            time.sleep(3)
        assert sent, f"{RUN_TIMEOUT}s 内结果没发回平台"
        assert "acc-pong" in sent[0]["text"] and sent[0]["chat_id"] == "acc-c1", sent[0]
        replies = [m for m in must(team("GET", f"/chats/{res['chat_id']}/messages?limit=50", me), "读对话")["messages"]
                   if m["role"] == "assistant"]
        assert replies and "acc-pong" in replies[0]["content"], replies


@pytest.mark.case("W-1155")
def test_admin_platform_switch(cp: Cp, me: Node) -> None:
    # 借 platforms 配好泛微桥接令牌（收尾还原），再把两个平台都关掉
    with platforms(cp, dingtalk=False, weaver=True), space_with_employees(cp, me) as (sid, made):
        cp.must("admin_channel_settings_set", {"weaver": False})
        view = cp.must("admin_channel_settings_get")
        assert (view["dingtalk"], view["weaver"], view["public_base_url_configured"]) == (False, False, True), view
        assert must(team("GET", "/channels/config", me), "读渠道开关") == {"enabled": False, "types": []}
        emp = new_employee(me, sid, made)
        weaver = {"channel_type": "weaver", "config": {"robot_token": "acc-rt", "callback_secret": acc_name("cb-secret")}}
        r = team("POST", f"/employees/{emp['id']}/channels", me, weaver)
        assert (r.status, r.body.get("code")) == (400, "team_channel_type_disabled"), r.body
        r = cp.admin("admin_channel_settings_set", {"weaver": "yes"})
        assert not r.ok, f"开关值不是布尔也存进去了: {r.body!r:.300}"

        assert cp.must("admin_channel_settings_set", {"weaver": True})["weaver"] is True
        assert [t["type"] for t in must(team("GET", "/channels/config", me), "读渠道开关")["types"]] == ["weaver"]
        inst = must(team("POST", f"/employees/{emp['id']}/channels", me, weaver), "连泛微")["id"]
        cp.must("admin_channel_settings_set", {"weaver": False})
        assert inst not in [c["id"] for c in must(team("GET", f"/spaces/{sid}/channels", me), "列空间连接")]
        cp.must("admin_channel_settings_set", {"weaver": True})
        assert inst in [c["id"] for c in must(team("GET", f"/spaces/{sid}/channels", me), "列空间连接")], "重新打开后连接没回来"


def im_ok(data: Any = None) -> dict[str, Any]:
    return {"ok": True, "data": json.dumps({"data": data or {}, "actionMsg": {"code": 0}}, ensure_ascii=False)}


class FakeE10Plugin:
    """扮演部署在 E10 里的桥接插件：后台线程长轮询控制面取指令，按 ``answer`` 回结果（默认 IM 指令一律答成功），
    记下收到的指令。"""

    def __init__(self, token: str, answer: Any = None) -> None:
        self.answer = answer or (lambda cmd: im_ok())
        self.auth = {"Authorization": f"Bearer {token}"}
        self.commands: list[dict[str, Any]] = []
        self.errors: list[str] = []
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._loop, daemon=True)

    def __enter__(self) -> "FakeE10Plugin":
        self.thread.start()
        return self

    def __exit__(self, *_: Any) -> None:
        self.stop.set()
        self.thread.join(40)  # 控制面的长轮询窗口 25 秒

    def _loop(self) -> None:
        while not self.stop.is_set():
            r = http("GET", f"{CP_URL}/team/hooks/weaver/bridge/poll", headers=self.auth, timeout=40)
            if r.status != 200:
                self.errors.append(f"poll {r.status} {r.body!r:.200}")
                time.sleep(1)
                continue
            for cmd in r.body.get("commands") or []:
                self.commands.append(cmd)
                done = http("POST", f"{CP_URL}/team/hooks/weaver/bridge/results", headers=self.auth,
                            json_body={"id": cmd["id"], **self.answer(cmd)})
                if done.status != 204:
                    self.errors.append(f"results {done.status}")

    def sent(self, url: str, timeout: float = 20, match: Any = None) -> list[dict[str, Any]]:
        deadline = time.time() + timeout
        while time.time() < deadline:
            hits = [c["param"] for c in self.commands if c.get("op") == "im" and c.get("url") == url
                    and (match is None or match(c["param"]))]
            if hits:
                return hits
            time.sleep(0.5 if timeout <= 60 else 3)
        raise AssertionError(f"{timeout}s 内插件没收到 {url} 指令；收到的: {self.commands!r:.800}；错误: {self.errors}")


def weaver_callback(secret: str, *, event: str, text: str, mid: str, group: str = "",
                    parts: list[dict[str, Any]] | None = None) -> Any:
    msg = {"sname": "acc 张三", "scid": "acc-cid", "suid": "acc-uid", "dt": [{"txt": {"v": text}}, *(parts or [])]}
    body = {"robotUid": "acc-robot-uid", "robotName": "acc机器人", "eventType": event, "msgSource": 1 if group else 0,
            "groupId": group or 0, "msgIds": [mid], "msg": json.dumps(msg, ensure_ascii=False)}
    return http("POST", f"{CP_URL}/team/hooks/weaver/callback", headers={"secret": secret}, json_body=body)


@pytest.mark.case("W-1161")
def test_weaver_callback_and_bridge(cp: Cp, me: Node) -> None:
    with platforms(cp, weaver=True) as token, space_with_employees(cp, me) as (sid, made):
        assert token, "lab 已经配了泛微桥接令牌（可能有真的 E10 插件在轮询），用例会抢它的指令：先在管理端清掉令牌再跑"
        emp = new_employee(me, sid, made)
        secret = acc_name("cb-secret")
        cfg = must(team("GET", "/channels/config", me), "读渠道开关")
        assert next(t for t in cfg["types"] if t["type"] == "weaver")["callback_url"].endswith(
            "/team/hooks/weaver/callback"), cfg
        inst = must(team("POST", f"/employees/{emp['id']}/channels", me, {
            "channel_type": "weaver", "config": {"robot_token": "acc-robot-token", "callback_secret": secret}}),
            "连泛微")["id"]
        assert http("GET", f"{CP_URL}/team/hooks/weaver/bridge/poll").status == 401
        assert http("GET", f"{CP_URL}/team/hooks/weaver/bridge/poll",
                    headers={"Authorization": "Bearer acc-wrong-token-000"}).status == 401
        assert weaver_callback("acc-wrong-secret", event="7", text="x", mid=acc_name("m")).status == 401

        def connection() -> dict[str, Any]:
            return next(c for c in must(team("GET", f"/employees/{emp['id']}/channels", me), "列员工连接")
                        if c["id"] == inst)

        with FakeE10Plugin(token) as plugin:
            deadline = time.time() + 40
            while connection()["connection"]["state"] != "connected" and time.time() < deadline:
                time.sleep(2)
            assert connection()["connection"]["state"] == "connected", connection()

            # 没关联的人单聊机器人 → 插件收到一条发给他本人的单聊，里面是绑定链接
            r = weaver_callback(secret, event="7", text="你好", mid=acc_name("m"))
            assert r.status == 200 and r.body == {"code": 0}, r.body
            single = plugin.sent("/send/sendSingleMsg")[-1]
            assert single["reciver"] == {"cid": "acc-cid", "uid": "acc-uid"} and single["robotToken"] == "acc-robot-token"
            url = re.search(r"(http\S+/team/channel-bind\?token=[\w-]+)", single["txt"]).group(1)
            done = http("POST", f"{CP_URL}/team/channel-bind", json_body={
                "token": url.split("token=", 1)[1], "username": USER, "password": PASSWORD})
            assert done.ok, f"绑定失败: {done.status} {done.body!r:.300}"
            view = connection()
            assert view["bot_name"] == "acc机器人" and view["config"].get("robot_uid") == "acc-robot-uid", view

            # 群里 @ 它 → 进一段归连接人的对话，消息带「名字：」前缀，@ 机器人的字样去掉
            group = acc_name("g")
            assert weaver_callback(secret, event="8", text="@acc机器人 acc 群里问一句", mid=acc_name("m"),
                                   group=group).status == 200
            deadline, msgs = time.time() + 20, []
            while time.time() < deadline and not msgs:
                chats = must(team("GET", f"/spaces/{sid}/chats", me), "列对话")
                for chat in (c for c in chats if c["employee_id"] == emp["id"]):
                    msgs += [m["content"] for m in must(team("GET", f"/chats/{chat['id']}/messages?limit=50", me),
                                                        "读对话")["messages"] if m["role"] == "user"]
                time.sleep(1)
            assert any(m.endswith("：acc 群里问一句") and "@acc机器人" not in m for m in msgs), msgs
            assert not plugin.errors, plugin.errors


@contextmanager
def weaver_employee(cp: Cp, me: Node, answer: Any = None, engine: str = "") -> Iterator[tuple[str, dict, str, Any]]:
    """打开泛微、建 acc- 员工连上泛微、扮演插件并等连接变 connected、用 marcus 关联提问人。
    产出 (空间, 员工, 回调密钥, 插件)。``engine`` 非空时员工按这个引擎真跑。"""
    with platforms(cp, weaver=True) as token, (team_space(cp, me, engine) if engine else _plain_space(cp, me)) as \
            (sid, emp):
        assert token, "lab 已经配了泛微桥接令牌（可能有真的 E10 插件在轮询），用例会抢它的指令：先在管理端清掉令牌再跑"
        secret = acc_name("cb-secret")
        inst = must(team("POST", f"/employees/{emp['id']}/channels", me, {
            "channel_type": "weaver", "config": {"robot_token": acc_name("rt"), "callback_secret": secret}}),
            "连泛微")["id"]
        with FakeE10Plugin(token, answer) as plugin:
            deadline = time.time() + 40
            while time.time() < deadline and next(c for c in must(team("GET", f"/employees/{emp['id']}/channels", me),
                                                                 "列员工连接") if c["id"] == inst)["connection"]["state"] != "connected":
                time.sleep(2)
            assert weaver_callback(secret, event="7", text="你好", mid=acc_name("m")).status == 200
            url = re.search(r"(http\S+/team/channel-bind\?token=[\w-]+)", plugin.sent("/send/sendSingleMsg")[-1]["txt"]).group(1)
            done = http("POST", f"{CP_URL}/team/channel-bind", json_body={
                "token": url.split("token=", 1)[1], "username": USER, "password": PASSWORD})
            assert done.ok, f"绑定失败: {done.status} {done.body!r:.300}"
            yield sid, emp, secret, plugin
            assert not plugin.errors, plugin.errors


#: _plain_space 建的空间里记员工的列表（收尾跟空间一起清掉），W-1162 要再建一名员工
_MADE: list[list[dict[str, Any]]] = []


@contextmanager
def _plain_space(cp: Cp, me: Node) -> Iterator[tuple[str, dict]]:
    with space_with_employees(cp, me) as (sid, made):
        _MADE.append(made)
        try:
            yield sid, new_employee(me, sid, made)
        finally:
            _MADE.remove(made)


# 1x1 透明 PNG
ACC_PNG = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")


@pytest.mark.case("W-1162")
def test_weaver_group_context_images_dedup_and_groups(cp: Cp, me: Node) -> None:
    group = acc_name("g")

    def answer(cmd: dict[str, Any]) -> dict[str, Any]:
        if cmd["op"] == "download":
            return {"ok": True, "data": ACC_PNG, "name": "acc-recent.png", "mime": "image/png"}
        url = cmd.get("url")
        if url == "/ai/getGroupMsgSummary":
            return im_ok({"datas": json.dumps([{"m": "acc-r1", "n": "acc 李四", "uid": "acc-u2", "c": "看这张[img]"}],
                                              ensure_ascii=False)})
        if url == "/msg/batchQueryMsgDetail":
            return im_ok({"details": [{"id": "acc-r1", "msg": json.dumps({"dt": [{"img": {"src": "acc-img-1"}}]})}]})
        if url == "/group/syncGroupInfo":
            return im_ok({"datas": [{"groupinfo": {"group_id": group, "name": "acc 研发群"}}]})
        return im_ok()

    with weaver_employee(cp, me, answer) as (sid, emp, secret, plugin):
        # 机器人按 Token 去重、回调密钥也不能重复：另一名员工用同一个 Token 或同一个回调密钥都被拒
        other = new_employee(me, sid, _MADE[-1])
        token = next(c for c in plugin.commands if c.get("url") == "/send/sendSingleMsg")["param"]["robotToken"]
        r = team("POST", f"/employees/{other['id']}/channels", me, {
            "channel_type": "weaver", "config": {"robot_token": token, "callback_secret": acc_name("cb-other")}})
        assert (r.status, r.body.get("code"), (r.body.get("data") or {}).get("field")) == \
            (409, "team_channel_app_in_use", "robot_token"), r.body
        r = team("POST", f"/employees/{other['id']}/channels", me, {
            "channel_type": "weaver", "config": {"robot_token": acc_name("rt-other"), "callback_secret": secret}})
        assert (r.status, (r.body.get("data") or {}).get("field")) == (409, "callback_secret"), r.body

        # 群里 @ 它：前面聊天里的图片下载下来、挂在这条消息上，正文里是「[图片]」
        assert weaver_callback(secret, event="8", text="@acc机器人 acc 结合上面那张图", mid=acc_name("m"),
                               group=group).status == 200
        deadline, hit = time.time() + 30, None
        while time.time() < deadline and hit is None:
            for chat in (c for c in must(team("GET", f"/spaces/{sid}/chats", me), "列对话") if c["employee_id"] == emp["id"]):
                for m in must(team("GET", f"/chats/{chat['id']}/messages?limit=50", me), "读对话")["messages"]:
                    if m["role"] == "user" and "acc 结合上面那张图" in m["content"]:
                        hit = m
            time.sleep(1)
        assert hit is not None, "群里的消息没进对话"
        assert [a["filename"] for a in hit["attachments"]] == ["acc-recent.png"], hit["attachments"]
        # 正文里这张图的标记带上附件 id，数字员工据此对上附件
        assert f"[acc 李四]: 看这张[图片: {hit['attachments'][0]['blob_id']}]" in hit["content"], hit["content"]
        assert any(c["op"] == "download" and c["file_id"] == "acc-img-1" for c in plugin.commands)
        # 连接上列出机器人聊过的群和群名
        view = next(c for c in must(team("GET", f"/employees/{emp['id']}/channels", me), "列员工连接")
                    if c["channel_type"] == "weaver")
        assert view["groups"] == [{"group_id": group, "name": "acc 研发群"}], view["groups"]


def _upload_answer(cmd: dict[str, Any]) -> dict[str, Any]:
    if cmd["op"] == "upload":
        return {"ok": True, "file_id": "acc-fid-" + cmd["name"]}
    return im_ok()


@pytest.mark.case("W-1163")
@pytest.mark.parametrize("engine", ENGINES)
def test_weaver_reply_files_go_back(cp: Cp, me: Node, engine: str) -> None:
    with weaver_employee(cp, me, _upload_answer, engine) as (sid, emp, secret, plugin):
        ask = fake({"tool": "attachment_upload", "input": {"filename": "acc-file.txt", "content": "acc-pong"}}, {"text": "好了"})
        assert weaver_callback(secret, event="7", text=ask, mid=acc_name("m")).status == 200
        files = plugin.sent("/send/sendSingleMsg", RUN_TIMEOUT, match=lambda p: "file" in p)
        assert files[0]["file"]["nm"] == "acc-file.txt" and files[0]["reciver"] == {"cid": "acc-cid", "uid": "acc-uid"}
        upload = next(c for c in plugin.commands if c["op"] == "upload")
        assert upload["name"] == "acc-file.txt" and "acc-pong" in base64.b64decode(upload["data"]).decode()
        assert upload["employee_id"] == "acc-uid"
        # 文字先到，文件随后
        texts = [i for i, c in enumerate(plugin.commands) if c.get("op") == "im" and "txt" in c.get("param", {})
                 and "好了" in c["param"]["txt"]]
        assert texts and texts[0] < plugin.commands.index(upload), plugin.commands


@pytest.mark.case("W-1164")
@pytest.mark.parametrize("engine", ENGINES)
def test_weaver_issue_results_go_back(cp: Cp, me: Node, engine: str) -> None:
    with weaver_employee(cp, me, engine=engine) as (sid, emp, secret, plugin):
        group = acc_name("g")
        text = "@acc机器人 /issue acc 结果回发\n" + fake(
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": "acc-pong"}}, {"text": "acc-pong"})
        assert weaver_callback(secret, event="8", text=text, mid=acc_name("m"), group=group).status == 200
        created = plugin.sent("/send/sendGroupMsg", 30, match=lambda p: "已创建任务" in p["txt"])[0]
        ident = re.search(r"已创建任务 (\S+)：acc 结果回发", created["txt"]).group(1)
        result = plugin.sent("/send/sendGroupMsg", RUN_TIMEOUT, match=lambda p: p["txt"].startswith(
            f"@acc 张三 📋 任务 {ident}：acc 结果回发"))[0]
        assert "acc-pong" in result["txt"] and result["groupId"] == group, result
        assert result["atUsers"] == [{"cid": "acc-cid", "uid": "acc-uid"}] and "rMsgId" not in result
