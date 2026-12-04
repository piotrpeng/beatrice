"""W-1007/W-1008：真实引擎、公共 HTTP 原始事件和对话文件票；不导入产品代码。"""
from __future__ import annotations

import base64
from contextlib import contextmanager
import posixpath
import shlex
import time
from typing import Any
from urllib.parse import urlencode

import pytest

from lab import Cp, Node, acc_name, fake
from test_team_chat import new_chat, send
from test_team_native_conversation import (anchor_from, assistant_text, chat_project, eventually, page, replay,
                                          wait_finished)
from test_team_employees import lab_model, wait_ai_users_gone
from test_team_project_runs import git_daemon
from test_team_tools import ENGINES, must, need_docker, team


@contextmanager
def team_space(cp: Cp, owner: Node, engine: str):
    name = acc_name("completion")
    space = must(team("POST", "/spaces", owner, {"name": name, "slug": name}), "建空间")
    employee = None
    try:
        employee = must(team("POST", f"/spaces/{space['id']}/employees", owner, {
            "name": acc_name("employee"), "engine": engine, "access": "space",
            "model": lab_model(owner, space["id"], engine)}), "建数字员工")
        yield space["id"], employee
    finally:
        # 删空间后控制面自己删员工的节点数据和 AI 账号（同 test_team_employees.space_with_employees），等它们消失
        must(team("DELETE", f"/spaces/{space['id']}", owner), "删除空间")
        wait_ai_users_gone(cp, [employee] if employee is not None else [])


def chat_file_access(me: Node, cid: str, path: str) -> dict[str, Any]:
    return must(team("POST", f"/chats/{cid}/file-access", me, {"path": path}), "申请对话文件票")


def chat_file(me: Node, cid: str, path: str) -> bytes:
    access = chat_file_access(me, cid, path)
    downloaded = Node(access["node"]["url"], access["token"]).get(
        "/fs/download?" + urlencode({"path": access["path"]}))
    assert downloaded.status == 200 and isinstance(downloaded.body, bytes), downloaded.body
    return downloaded.body


def scripted_turn(me: Node, cid: str, *steps: dict[str, Any]) -> str:
    rid = send(me, cid, fake(*steps))["run_id"]
    wait_finished(me, cid, rid)
    return rid


def observe_workspace(me: Node, cid: str, files: list[str], *, before_probe: str = "") -> tuple[str, bool, list[bytes]]:
    # 文件票只读本对话的发布目录。由实际引擎把工作目录里的字节复制到该目录。
    prefix = acc_name("probe")
    root = chat_file_access(me, cid, ".")["root"]
    publish = [f"pwd > {shlex.quote(posixpath.join(root, prefix + '-cwd'))}",
               f"if test -d .git; then printf git; else printf non-git; fi > {shlex.quote(posixpath.join(root, prefix + '-git'))}"]
    publish += [f"cat -- {shlex.quote(name)} > {shlex.quote(posixpath.join(root, prefix + '-' + str(i)))}"
                for i, name in enumerate(files)]
    if before_probe:
        publish.insert(0, before_probe)
    scripted_turn(me, cid, {"bash": " && ".join(publish)}, {"text": "acc-workspace-observed"})
    cwd = chat_file(me, cid, prefix + "-cwd").decode().strip()
    assert cwd.startswith("/") and "/workspaces/" in cwd, cwd
    git_state = chat_file(me, cid, prefix + "-git")
    assert git_state in {b"git", b"non-git"}, git_state
    return cwd, git_state == b"git", [chat_file(me, cid, prefix + "-" + str(i)) for i, _ in enumerate(files)]


def write_step(engine: str, cwd: str, name: str, content: str, previous: str | None = None) -> dict[str, Any]:
    if engine == "claude":
        path = posixpath.join(cwd, name)
        if previous is None:
            return {"tool": "Write", "input": {"file_path": path, "content": content}}
        return {"tool": "Edit", "input": {"file_path": path, "old_string": previous, "new_string": content}}
    if previous is None:
        patch = f"*** Add File: {name}\n" + "".join(f"+{line}\n" for line in content.splitlines())
    else:
        patch = (f"*** Update File: {name}\n@@\n" +
                 "".join(f"-{line}\n" for line in previous.splitlines()) +
                 "".join(f"+{line}\n" for line in content.splitlines()))
    return {"tool": "apply_patch", "input": {"patch": f"*** Begin Patch\n{patch}*** End Patch\n"}}


def command(me: Node, cid: str, body: dict[str, Any], *, succeeds: bool = True) -> dict[str, Any]:
    accepted = must(team("POST", f"/chats/{cid}/commands", me, body), "提交原生命令")
    duplicate = must(team("POST", f"/chats/{cid}/commands", me, body), "幂等重送原生命令")
    assert duplicate["command_id"] == accepted["command_id"]
    ack = eventually(lambda: must(team("GET", f"/chats/{cid}/commands/{accepted['command_id']}", me), "读命令ACK"),
                     lambda result: result["status"] in {"completed", "failed"}, "原生命令未ACK")
    assert ack["status"] == ("completed" if succeeds else "failed"), ack
    assert must(team("GET", f"/chats/{cid}/commands/{accepted['command_id']}", Node(me.url, me.token)),
                "冷读命令ACK") == ack
    return ack


def change_states(me: Node, cid: str, run_id: str | None = None) -> list[dict[str, Any]]:
    rows, _ = replay(me, cid)
    return [r for r in rows if r["event"].get("type") == "team_turn_change_state"
            and (run_id is None or r["run_id"] == run_id)]


def turn_change(me: Node, cid: str, state: dict[str, Any], action: str, expected: str,
                *, succeeds: bool = True) -> dict[str, Any]:
    return command(me, cid, {"request_id": acc_name(action), "type": "turn_change",
        "expected_revision": page(me, cid)["revision"],
        "change_set": {"run_id": state["run_id"], "native_turn_id": state["event"]["native_turn_id"]},
        "action": action, "expected_state": expected}, succeeds=succeeds)


@pytest.mark.case("W-1007")
@pytest.mark.weekly
@pytest.mark.slow(1200)
@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("project_kind", ["awb", "ssh"])
def test_text_media_mapping_exact_utf8_and_active_content_stays_source(cp: Cp, me: Node, engine: str,
                                                                      project_kind: str) -> None:
    need_docker()
    with git_daemon() as (git_url, _bare), team_space(cp, me, engine) as (sid, emp):
        project = chat_project(me, sid, emp, project_kind, git_url)
        cid = new_chat(me, sid, emp, project_id=project)["id"]
        prefix = acc_name("media")
        text = "中文与 emoji 🐈\n" + acc_name("utf8") + "\n"
        # Write / apply_patch 都输入带终止 LF 的完整文本；发布与源文件仍逐字节比较。
        html = '<html><script>globalThis.accUnsafe=true</script><body>acc-source</body></html>\n'
        svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="globalThis.accUnsafe=true"/>\n'
        valid = {prefix + ".txt": text, prefix + ".html": html, prefix + ".svg": svg}
        png = prefix + ".png"
        png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
        png_bytes = base64.b64decode(png_base64)
        scripted_turn(me, cid, {"text": "acc-media-root"})
        cwd, _, _ = observe_workspace(me, cid, [])
        steps = [write_step(engine, cwd, name, content) for name, content in valid.items()]
        steps.append({"bash": f"printf %s {shlex.quote(png_base64)} | base64 -d > {shlex.quote(png)}"})
        if engine == "claude":
            steps.extend({"tool": "Read", "input": {"file_path": posixpath.join(cwd, name)}} for name in [*valid, png])
        else:
            steps.append({"tool": "view_image", "input": {"path": posixpath.join(cwd, png)}})
        rid = scripted_turn(me, cid, *steps, {"text": "acc-media-done"})
        rows, _ = replay(me, cid)
        media = [r["event"] for r in rows if r["run_id"] == rid and r["event"].get("type") == "team_media"]
        for name, content in valid.items():
            matches = [m for m in media if posixpath.basename(m["source_path"]) == name]
            assert len(matches) == 1, (name, media)
            item = matches[0]
            assert item["mime"] == "text/plain", item
            access = must(team("POST", f"/chats/{cid}/file-access", me, {"path": item["path"]}), "申请发布文本票")
            assert access["root"].endswith("/tmp/chats/" + cid)
            assert access["path"].startswith(access["root"] + "/")
            downloaded = Node(access["node"]["url"], access["token"]).get("/fs/download?" + urlencode({"path": access["path"]}))
            assert downloaded.status == 200 and downloaded.body == content.encode("utf-8"), downloaded.body
            assert team("POST", f"/chats/{cid}/file-access", me, {"path": "../" + name}).status == 403
        # 无法稳定从原生工具产生结构化输出的恶意字节，按清单由定向边界测试覆盖。
        if engine == "claude":
            reads = {block["id"] for row in rows if row["run_id"] == rid and row["direction"] == "inbound"
                     and row["event"].get("type") == "assistant"
                     for block in (row["event"].get("message") or {}).get("content", [])
                     if block.get("type") == "tool_use" and block.get("name") == "Read"
                     and posixpath.basename((block.get("input") or {}).get("file_path", "")) == png}
            images = [image for row in rows if row["run_id"] == rid and row["direction"] == "inbound"
                      and row["event"].get("type") == "user"
                      for result in (row["event"].get("message") or {}).get("content", [])
                      if result.get("type") == "tool_result" and result.get("tool_use_id") in reads
                      and not result.get("is_error") and isinstance(result.get("content"), list)
                      for image in result["content"] if image.get("type") == "image"]
            assert any(image.get("source", {}).get("type") == "base64"
                       and image["source"].get("media_type") == "image/png"
                       and base64.b64decode(image["source"]["data"], validate=True) == png_bytes
                       for image in images), "Read成功结果缺少实际PNG字节"
        else:
            viewed = [row["event"]["params"]["item"] for row in rows if row["run_id"] == rid
                      and row["direction"] == "inbound" and row["event"].get("method") == "item/completed"
                      and row["event"].get("params", {}).get("item", {}).get("type") == "imageView"]
            assert any(posixpath.basename(item.get("path", "")) == png for item in viewed), "缺少真实imageView完成结果"
            published = [item for item in media if posixpath.basename(item["source_path"]) == png]
            assert len(published) == 1 and published[0]["mime"] == "image/png", published
            access = must(team("POST", f"/chats/{cid}/file-access", me,
                               {"path": published[0]["path"]}), "申请发布图片票")
            downloaded = Node(access["node"]["url"], access["token"]).get(
                "/fs/download?" + urlencode({"path": access["path"]}))
            assert downloaded.status == 200 and downloaded.body == png_bytes, "发布图片字节不符"
        cold, _ = replay(Node(me.url, me.token), cid, limit=2)
        assert cold == rows, "冷回放修改或丢失媒体映射"
        _, _, source = observe_workspace(me, cid, [*valid, png])
        assert source == [content.encode("utf-8") for content in valid.values()] + [png_bytes]


@pytest.mark.case("W-1008")
@pytest.mark.weekly
@pytest.mark.slow(1800)
@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("project_kind", ["awb", "ssh"])
@pytest.mark.parametrize("git", [True, False], ids=["git", "non-git"])
def test_turn_change_ack_bytes_state_conflicts_and_fork_isolation(cp: Cp, me: Node, engine: str,
                                                                 project_kind: str, git: bool) -> None:
    need_docker()
    with git_daemon() as (git_url, _bare), team_space(cp, me, engine) as (sid, emp):
        project = chat_project(me, sid, emp, project_kind, git_url)
        cid = new_chat(me, sid, emp, project_id=project)["id"]
        name = acc_name("change") + ".txt"
        before, after, conflict = (acc_name(label) + "\n" for label in ("before", "after", "conflict"))
        baseline_shell = f"printf %s {shlex.quote(before)} > {shlex.quote(name)}"
        if git:
            baseline_shell += (f" && (test -d .git || git init -q) && git add -- {shlex.quote(name)}"
                               " && git -c user.name=acc -c user.email=acc@example.com commit -qm acc-base")
        else:
            baseline_shell += " && ! git rev-parse --show-toplevel"
        checkout = [{"tool": "repo_checkout", "input": {"url": git_url}}] if git and project_kind == "awb" else []
        scripted_turn(me, cid, *checkout, {"bash": baseline_shell}, {"text": "acc-base-ready"})
        source_cwd, is_git, initial = observe_workspace(me, cid, [name])
        assert is_git is git, "实际cwd的Git状态与参数不符"
        assert initial == [before.encode()]
        steps = []
        if engine == "claude":
            steps.append({"tool": "Read", "input": {"file_path": posixpath.join(source_cwd, name)}})
        modified = scripted_turn(me, cid, *steps, write_step(engine, source_cwd, name, after, before),
                                 {"text": "acc-changed"})
        states = change_states(me, cid, modified)
        assert states, "真实修改没有可持久化的改动状态"
        state = states[-1]
        _, _, applied = observe_workspace(me, cid, [name])
        assert applied == [after.encode()]
        event = state["event"]
        assert event["workspace_state"] == "applied" and event["is_reversible"] is True, event
        assert event["record_id"] and event["digest"]
        for action, expected, result, content in (("undo", "applied", "undone", before), ("reapply", "undone", "applied", after)):
            ack = turn_change(me, cid, state, action, expected)
            assert ack["result"]["workspace_state"] == result, ack
            _, _, observed = observe_workspace(me, cid, [name])
            assert observed == [content.encode()]
            persisted = change_states(Node(me.url, me.token), cid, modified)[-1]["event"]
            assert persisted["workspace_state"] == result and persisted["record_id"] == event["record_id"]
            assert persisted["digest"] == event["digest"] and persisted["is_reversible"] is True
            stale = team("POST", f"/chats/{cid}/commands", me, {"request_id": acc_name("stale-state"), "type": "turn_change",
                "expected_revision": page(me, cid)["revision"], "change_set": {"run_id": modified, "native_turn_id": event["native_turn_id"]},
                "action": action, "expected_state": expected})
            assert stale.status == 409, stale.body
        history, snapshot = replay(me, cid)
        target = acc_name("fork")
        command(me, cid, {"request_id": acc_name("fork-command"), "expected_revision": snapshot["revision"], "type": "fork",
            "target_chat_id": target, "anchor": anchor_from(
                [row for row in history if row["run_id"] == modified], engine, "assistant")})
        target_states = change_states(me, target)
        assert target_states, "分支没有继承改动状态"
        inherited = next(s for s in reversed(target_states) if s["event"]["native_turn_id"] == event["native_turn_id"])
        target_run = inherited["run_id"]
        assert target_run != modified, "分支仍引用源运行"
        target_cwd, _, inherited_bytes = observe_workspace(me, target, [name])
        assert target_cwd != source_cwd, "fork没有独立cwd"
        assert inherited_bytes == [after.encode()]
        assert inherited["event"]["is_reversible"] is True, "安全文本的继承改动被静默降为不可逆"
        turn_change(me, target, inherited, "undo", "applied")
        _, _, target_bytes = observe_workspace(me, target, [name])
        assert target_bytes == [before.encode()]
        assert replay(me, cid)[0] == history, "分支撤销修改源历史"
        _, _, source_bytes = observe_workspace(me, cid, [name])
        assert source_bytes == [after.encode()], "分支撤销污染源cwd"
        stale_revision = team("POST", f"/chats/{target}/commands", me, {"request_id": acc_name("stale-revision"), "type": "turn_change",
            "expected_revision": page(me, target)["revision"] + 1,
            "change_set": {"run_id": target_run, "native_turn_id": event["native_turn_id"]}, "action": "reapply", "expected_state": "undone"})
        assert stale_revision.status == 409, stale_revision.body
        # 在原改动记录之外用 Bash 改字节，随后仍对原记录请求撤销。
        scripted_turn(me, cid, {"bash": f"printf %s {shlex.quote(conflict)} > {shlex.quote(name)}"},
                      {"text": "acc-external-edit"})
        turn_change(me, cid, state, "undo", "applied", succeeds=False)
        _, _, source_bytes = observe_workspace(me, cid, [name])
        assert source_bytes == [conflict.encode()], "失败的撤销覆盖外部修改"
        assert change_states(me, cid, modified)[-1]["event"]["workspace_state"] == "applied"
        if not git:
            opaque_name = acc_name("opaque") + ".txt"
            opaque = scripted_turn(me, cid, {"bash": f"printf acc-opaque > {shlex.quote(opaque_name)}"},
                                   {"text": "acc-opaque-done"})
            unsupported = change_states(me, cid, opaque)
            assert unsupported and unsupported[-1]["event"]["is_reversible"] is False
            rejected = team("POST", f"/chats/{cid}/commands", me, {
                "request_id": acc_name("unsupported"), "type": "turn_change", "expected_revision": page(me, cid)["revision"],
                "change_set": {"run_id": opaque, "native_turn_id": unsupported[-1]["event"]["native_turn_id"]},
                "action": "undo", "expected_state": "applied"})
            assert (rejected.status, rejected.code) == (409, "team_turn_change_unsupported"), rejected.body


@pytest.mark.case("W-1134")
@pytest.mark.parametrize("engine", ENGINES)
def test_history_stays_identical_after_background_merge_and_rollback_still_works(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        for text in (fake({"text": "三段话的自我介绍（脚本回一句即可）"}), fake({"text": "acc-merge-second"})):
            wait_finished(me, cid, send(me, cid, text)["run_id"])
        rows, before = replay(me, cid, limit=200)
        # 控制面每分钟合并一批已结束轮次的事件批次；外部看不到合并本身，等过两轮后核对历史逐条不变
        time.sleep(130)
        merged, after = replay(me, cid, limit=200)
        assert merged == rows and after["high_watermark"] == before["high_watermark"]
        assert [r["seq"] for r in page(me, cid, after=5, limit=7)["events"]] == [r["seq"] for r in rows[5:12]]
        command(me, cid, {"request_id": acc_name("rollback"), "type": "rollback",
                          "expected_revision": after["revision"], "anchor": anchor_from(rows, engine, "assistant")})
        follow = send(me, cid, fake({"text": "acc-merge-continued"}))["run_id"]
        wait_finished(me, cid, follow)
        continued, _ = replay(me, cid, limit=200)
        assert "acc-merge-continued" in assistant_text(continued, follow, engine)
