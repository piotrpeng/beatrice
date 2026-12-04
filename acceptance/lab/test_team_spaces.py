"""Team · 团队空间与成员：W-01 ~ W-04、W-730、W-1167。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

import http.client
import json
import socket
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any
from urllib.parse import urlsplit

import pytest

from lab import CP_URL, Node, Resp, acc_name
from lab import http as lab_http


def team(method: str, path: str, node: Node, body: Any = None) -> Resp:
    return lab_http(method, f"{CP_URL}/team/v1{path}", json_body=body, token=node.token)


class EventTap:
    """先连上再动手：后台线程读 ``/team/v1/events``（SSE），攒下连上之后推来的事件。

    服务端的实时事件只在内存里推送、不落库不回放，所以必须在动作发生之前 ``with listen(node) as tap``，
    之后用 :meth:`wait` 等目标事件到达；要断言「没收到」时先 :meth:`settle` 让该到的都到了。
    """

    def __init__(self, node: Node) -> None:
        self.node = node
        self._events: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._ready = threading.Event()
        self._connected = False
        self._error: object = None
        self._stop = False
        self._conn: http.client.HTTPConnection | None = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        url = urlsplit(CP_URL)
        cls = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        conn = self._conn = cls(url.hostname, url.port, timeout=60)
        try:
            conn.request("GET", "/team/v1/events",
                         headers={"Authorization": f"Bearer {self.node.token}", "Accept": "text/event-stream"})
            resp = conn.getresponse()
            if resp.status != 200:
                self._error = (resp.status, resp.read()[:300])
                return
            for raw in resp:
                line = raw.decode("utf-8").rstrip("\n")
                if not line.startswith("data:"):
                    continue
                frame = json.loads(line[5:].strip())
                if frame["type"] == "ready":
                    self._connected = True
                    self._ready.set()
                else:
                    with self._lock:
                        self._events.append(frame)
        except (OSError, ValueError, http.client.HTTPException) as e:
            if not self._stop:
                self._error = e
        finally:
            self._ready.set()

    def __enter__(self) -> EventTap:
        self._thread.start()
        assert self._ready.wait(15) and self._connected, f"没连上事件流: {self._error!r}"
        return self

    def __exit__(self, *exc: object) -> None:
        self._stop = True
        if self._conn is not None and self._conn.sock is not None:
            try:
                self._conn.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            self._conn.close()
        self._thread.join(5)

    def events(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._events)

    def settle(self, seconds: float = 2.0) -> list[dict[str, Any]]:
        """等一会儿让该到的事件都到，再返回连上之后收到的全部事件。"""
        time.sleep(seconds)
        return self.events()

    def wait(self, match: Callable[[dict[str, Any]], bool], what: str, timeout: float = 20) -> list[dict[str, Any]]:
        """等到至少一个事件满足 ``match``，返回满足的全部事件（按到达顺序）。"""
        deadline = time.time() + timeout
        while True:
            got = [e for e in self.events() if match(e)]
            if got:
                return got
            assert time.time() < deadline and self._error is None, \
                f"{timeout:.0f}s 内没收到{what}；已收到 {[e['type'] for e in self.events()]}，连接错误 {self._error!r}"
            time.sleep(0.2)


def listen(node: Node) -> EventTap:
    return EventTap(node)


@contextmanager
def new_space(owner: Node) -> Iterator[dict[str, Any]]:
    slug = acc_name("team")
    r = team("POST", "/spaces", owner, {"name": slug, "slug": slug})
    assert r.ok, f"建团队空间失败: {r.status} {r.body!r:.300}"
    try:
        yield r.result
    finally:
        r = team("DELETE", f"/spaces/{r.result['id']}", owner)
        assert r.ok, f"删团队空间失败: {r.status} {r.body!r:.300}"


@pytest.mark.case("W-01")
def test_create_space_creator_is_owner(me: Node) -> None:
    with new_space(me) as space:
        sid, slug = space["id"], space["slug"]
        assert space["role"] == "owner"
        assert space["issue_prefix"] == "ACCT"  # slug acc-team-xxxx 的字母数字取前 4 位
        listed = {s["id"]: s["role"] for s in team("GET", "/spaces", me).result}
        assert listed.get(sid) == "owner"
        members = team("GET", f"/spaces/{sid}/members", me).result
        assert [m["role"] for m in members] == ["owner"]
        again = team("POST", "/spaces", me, {"name": slug, "slug": slug})
        assert again.status == 409
    assert sid not in {s["id"] for s in team("GET", "/spaces", me).result}
    assert team("GET", f"/spaces/{sid}", me).status == 404


@pytest.mark.case("W-02")
def test_outsider_sees_nothing(me: Node, tmp_account) -> None:
    other = tmp_account().login()
    with new_space(me) as space:
        sid = space["id"]
        assert sid not in {s["id"] for s in team("GET", "/spaces", other).result}
        assert team("GET", f"/spaces/{sid}", other).status == 404
        assert team("GET", f"/spaces/{sid}/members", other).status == 404
        assert team("PATCH", f"/spaces/{sid}", other, {"name": "x"}).status == 404
        assert team("DELETE", f"/spaces/{sid}", other).status == 404
        assert team("GET", f"/spaces/{sid}", me).result["name"] == space["name"]


@pytest.mark.case("W-03")
def test_members_roles_and_last_owner(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        found = team("GET", f"/spaces/{sid}/candidates?q={acct.username}", me).result
        assert [c["user_id"] for c in found] == [acct.user_id]
        assert team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}).ok
        assert {s["id"]: s["role"] for s in team("GET", "/spaces", other).result}.get(sid) == "member"
        # member 不能改设置、不能加人
        assert team("PATCH", f"/spaces/{sid}", other, {"name": "x"}).status == 403
        assert team("POST", f"/spaces/{sid}/members", other, {"user_id": acct.user_id}).status == 403
        # 唯一的 owner 不能降级、不能离开
        my_id = next(m["user_id"] for m in team("GET", f"/spaces/{sid}/members", me).result if m["role"] == "owner")
        assert team("PATCH", f"/spaces/{sid}/members/{my_id}", me, {"role": "admin"}).status == 400
        assert team("POST", f"/spaces/{sid}/leave", me).status == 400
        # 升为 admin 后能改设置，但动不了 owner
        assert team("PATCH", f"/spaces/{sid}/members/{acct.user_id}", me, {"role": "admin"}).ok
        assert team("PATCH", f"/spaces/{sid}", other, {"description": "acc"}).ok
        assert team("PATCH", f"/spaces/{sid}/members/{my_id}", other, {"role": "member"}).status == 403
        assert team("DELETE", f"/spaces/{sid}", other).status == 403


@pytest.mark.case("W-1167")
def test_share_link_join(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        first = team("POST", f"/spaces/{sid}/share-links", me, {"role": "member", "expires_in": 168})
        assert first.ok, first.body
        link = team("POST", f"/spaces/{sid}/share-links", me, {"role": "admin", "expires_in": 24}).result
        code = link["code"]
        # 给人转发的地址在部署环境里打得开，页面把人带到桌面深链
        assert link["url"].endswith(f"/team/join?code={code}"), link["url"]
        page = lab_http("GET", link["url"])
        assert page.status == 200 and f"kwork://team/join/{code}".encode() in page.body, page.status
        # 新链接生成后旧的立即失效
        assert team("POST", "/share-links/join", other, {"code": first.result["code"]}).code == "team_share_link_invalid"
        info = team("GET", f"/share-links/{code}", other).result
        assert (info["space_name"], info["role"], info["already_member"]) == (space["name"], "admin", False)
        assert "space_id" not in info
        joined = team("POST", "/share-links/join", other, {"code": code})
        assert joined.ok and joined.result["member"]["role"] == "admin", joined.body
        assert {s["id"]: s["role"] for s in team("GET", "/spaces", other).result}.get(sid) == "admin"
        assert team("POST", "/share-links/join", other, {"code": code}).status == 409
        listed = team("GET", f"/spaces/{sid}/share-links", me).result
        assert [(x["id"], x["use_count"]) for x in listed] == [(link["id"], 1)]
        # 撤销后再也打不开
        assert team("DELETE", f"/spaces/{sid}/share-links/{link['id']}", me).ok
        assert team("GET", f"/share-links/{code}", other).status == 404


@pytest.mark.case("W-04")
def test_member_gets_realtime_events(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space, listen(other) as tap:
        sid = space["id"]
        assert team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id}).ok
        added = tap.wait(lambda e: e["type"] == "member:added" and e["user_id"] == acct.user_id, "member:added")
        assert added[0]["payload"]["space"]["id"] == sid
        # 被加进来之后，该空间的全体事件也实时推给他（连接在加入之前就建好了）
        assert team("PATCH", f"/spaces/{sid}", me, {"description": "acc-changed"}).ok
        updated = tap.wait(lambda e: e["type"] == "space:updated"
                           and e["payload"]["space"]["description"] == "acc-changed", "space:updated")
        assert updated[-1]["space_id"] == sid
        assert team("DELETE", f"/spaces/{sid}/members/{acct.user_id}", me).ok
        removed = tap.wait(lambda e: e["type"] == "member:removed" and e["payload"].get("user_id") == acct.user_id,
                           "member:removed")
        assert removed[-1]["payload"] == {"space_id": sid, "user_id": acct.user_id}
        assert team("GET", f"/spaces/{sid}", other).status == 404
        # 移出之后不再收到这个空间的事件
        assert team("PATCH", f"/spaces/{sid}", me, {"description": "acc-after-removed"}).ok
        assert not [e for e in tap.settle() if e["type"] == "space:updated"
                    and e["payload"]["space"]["description"] == "acc-after-removed"]


@pytest.mark.case("W-730")
def test_pin_list_carries_status_and_icon_for_the_sidebar(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        issue = team("POST", f"/spaces/{sid}/issues", me, {"title": acc_name("issue"), "status": "in_progress"})
        assert issue.ok, issue.body
        project = team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj"), "icon": "🚀"})
        assert project.ok, project.body
        for kind, item in (("issue", issue.result), ("project", project.result)):
            assert team("POST", f"/spaces/{sid}/pins", me, {"item_type": kind, "item_id": item["id"]}).ok
        pins = {p["item_type"]: p for p in team("GET", f"/spaces/{sid}/pins", me).result}
        # 侧栏据此画任务的状态圈、项目的图标
        assert pins["issue"]["status"] == "in_progress" and pins["issue"]["status_category"] == "started"
        assert pins["issue"]["status_color"]
        assert pins["project"]["icon"] == "🚀"
        # 任务改了状态，置顶列表跟着变
        assert team("PATCH", f"/issues/{issue.result['id']}", me, {"status": "done"}).ok
        done = {p["item_type"]: p for p in team("GET", f"/spaces/{sid}/pins", me).result}["issue"]
        assert (done["status"], done["status_category"]) == ("done", "done")
