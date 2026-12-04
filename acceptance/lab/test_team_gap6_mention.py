"""Team · 体验对齐 Multica 第六轮 · 「用数字员工创建」输入框的 @ 与粘贴图片：W-880 ~ W-882（[双]：Claude、Codex 各跑）。

输入框里粘的图随请求的 `inline_attachment_ids` 交给服务端，数字员工建任务时才挂到新任务上：
正文里保留了 `attachment://` 引用的挂成嵌入附件，没保留的退回普通附件，文件不丢。
"""

from __future__ import annotations

import time

import pytest

from lab import Cp, Node, acc_name, fake
from test_team_issue_core import upload
from test_team_spaces import listen
from test_team_tools import ENGINES, TERMINAL, must, quick_create_outcome, team, team_space


def quick(me: Node, sid: str, emp: dict, **body):
    return team("POST", f"/spaces/{sid}/issues/quick-create", me, {"employee_id": emp["id"], **body})


def stop(me: Node, run_id: str) -> None:
    """不让数字员工真跑：校验用例排出运行后立刻停掉。"""
    deadline = time.time() + 30
    while time.time() < deadline:
        status = must(team("GET", f"/runs/{run_id}", me), "读运行")["status"]
        if status in TERMINAL:
            return
        r = team("POST", f"/runs/{run_id}/cancel", me)
        if r.ok:
            return
        time.sleep(1)


@pytest.mark.case("W-880")
@pytest.mark.parametrize("engine", ENGINES)
def test_quick_create_validates_inline_and_tray_attachments(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        pasted, clip = upload(me, sid, "acc-pasted.png"), upload(me, sid, "acc-clip.txt")
        # 不是数组 / 不存在的文件 → 当场 400，不排运行
        for key in ("attachment_ids", "inline_attachment_ids"):
            assert quick(me, sid, emp, prompt="x", **{key: pasted}).status == 400, f"{key} 不是数组却收下了"
            r = quick(me, sid, emp, prompt="x", **{key: ["acc-no-such-blob"]})
            assert r.status == 400 and "team_attachment_not_found" in str(r.body), f"{key} 带不存在的文件: {r.status} {r.body!r:.300}"
        # 一个嵌入的（inline_attachment_ids）、一个非嵌入的（attachment_ids）→ 202
        r = quick(me, sid, emp, prompt=f"看图 ![acc-pasted.png](attachment://{pasted})", inline_attachment_ids=[pasted], attachment_ids=[clip])
        assert r.status == 202, f"{r.status} {r.body!r:.400}"
        stop(me, r.result["run_id"])


@pytest.mark.case("W-881")
@pytest.mark.parametrize("engine", ENGINES)
def test_quick_create_binds_pasted_image_and_tray_file_to_the_new_issue(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        pasted, clip = upload(me, sid, "acc-pasted.png"), upload(me, sid, "acc-clip.txt")
        prompt = fake({"tool": "issue_create", "input": {
            "title": acc_name("w881"), "description": f"![acc-pasted.png](attachment://{pasted})"}})
        with listen(me) as tap:
            r = quick(me, sid, emp, prompt=prompt, inline_attachment_ids=[pasted], attachment_ids=[clip])
            assert r.status == 202, f"{r.status} {r.body!r:.400}"
            item = quick_create_outcome(tap, emp)
        assert item["type"] == "quick_create_done", f"没建出任务: {item!r:.600}"
        issue = must(team("GET", f"/issues/{item['issue_id']}", me), "读任务")
        got = {a["filename"]: a["embedded"] for a in issue["attachments"]}
        assert set(got) == {"acc-pasted.png", "acc-clip.txt"}, f"新任务的附件不对: {got}"
        assert got["acc-clip.txt"] is False, "非嵌入的文件被标成了嵌入"
        # 图是否嵌入看数字员工有没有把引用留在描述里；留了就必须是嵌入，没留就退回普通附件，文件都不丢
        assert got["acc-pasted.png"] is (f"attachment://{pasted}" in issue["description"]), f"嵌入标记和描述不一致: {got} / {issue['description']!r:.300}"


@pytest.mark.case("W-882")
@pytest.mark.parametrize("engine", ENGINES)
def test_quick_create_failed_inbox_title_shows_the_mention_name_only(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        # 脚本带非法日期建任务，服务端拒绝后回文字收尾，任务没建出来 → quick_create_failed
        prompt = (f"[@{emp['name']}](mention://employee/{emp['id']})\n" + fake(
            {"tool": "issue_create", "input": {"title": acc_name("w882"), "due_date": "not-a-date"}},
            {"text": "could not create"}))
        with listen(me) as tap:
            r = quick(me, sid, emp, prompt=prompt)
            assert r.status == 202, f"{r.status} {r.body!r:.400}"
            item = quick_create_outcome(tap, emp)
        assert item["type"] == "quick_create_failed", f"不该建出任务: {item!r:.600}"
        assert "mention://" not in item["title"] and item["title"].startswith(f"@{emp['name']}"), f"收件箱标题带着链接标记: {item['title']!r}"
        assert item["details"]["original_prompt"] == prompt, "原话要原样留着，方便重试"
