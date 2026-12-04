#!/usr/bin/env python3
"""lab 上常驻的 Team 模式演示空间（账号 marcus）。只经控制面对外 HTTP。

    python scripts/lab/seed_team_demo.py           空间不存在就建；已存在就什么都不做
    python scripts/lab/seed_team_demo.py --reset   删掉旧的演示空间（连同它的数字员工账号）再建

名字和 slug 都不带 acc-，流水线清用例数据时不会扫到。数字员工全用 Codex（订阅模式）。
建好后会真跑几次：两条任务、一次自动化、一条对话，用来演示执行日志和回复；目标里小队 leader 复盘一次、
后端工程师起草一次计划，用来演示进展汇报和「待你确认计划」。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "acceptance" / "lab"))

from lab import CP_URL, Cp, Node, Resp, delete_operator, http  # noqa: E402

SLUG = "demo"


def team(node: Node, method: str, path: str, body: Any = None) -> Resp:
    return http(method, f"{CP_URL}/team/v1{path}", json_body=body, token=node.token, timeout=120)


def must(node: Node, method: str, path: str, body: Any = None) -> Any:
    r = team(node, method, path, body)
    if not r.ok:
        sys.exit(f"{method} {path} 失败: {r.status} {r.body!r:.600}")
    return r.result


def find_space(me: Node) -> dict[str, Any] | None:
    return next((s for s in must(me, "GET", "/spaces") if s.get("slug") == SLUG), None)


def drop(cp: Cp, me: Node, space: dict[str, Any]) -> None:
    names = [e["username"] for e in must(me, "GET", f"/spaces/{space['id']}/employees?include_archived=true")]
    must(me, "DELETE", f"/spaces/{space['id']}")
    for name in names:  # 删空间只停用 AI 账号，账号本身另删
        delete_operator(cp, name)


def mention(kind: str, ident: str, label: str) -> str:
    return f"[@{label}](mention://{kind}/{ident})"


def seed(me: Node) -> dict[str, Any]:
    my_id = str(me.login["user"]["id"])
    my_name = str(me.login["user"].get("display_name") or me.login["user"].get("username") or "marcus")

    space = must(me, "POST", "/spaces", {
        "name": "演示空间", "slug": SLUG, "issue_prefix": "DEMO",
        "description": "演示 Team 模式用的团队空间：一个小团队在做官网改版和会员系统。",
        "context": "团队在做两件事：官网改版（2026 Q4 上线）和会员积分系统。回复用中文，先给结论再给细节。",
    })
    sid = space["id"]

    models = [m["id"] for m in must(me, "GET", f"/spaces/{sid}/models?engine=codex")["models"]]
    if not models:
        sys.exit("Codex 没有可用模型")
    model = models[0]

    skills = [
        must(me, "POST", f"/spaces/{sid}/skills", {
            "name": "代码评审清单", "description": "提交前按清单自查：命名、错误处理、测试、文档",
            "content": "# 代码评审清单\n\n1. 命名能看懂\n2. 错误不吞\n3. 有对应测试\n4. 行为变了就改文档\n",
        }),
        must(me, "POST", f"/spaces/{sid}/skills", {
            "name": "接口设计规范", "description": "REST 接口的命名、分页、错误码约定",
            "content": "# 接口设计规范\n\n- 资源名用复数名词\n- 分页用 cursor + limit\n- 错误返回 {code, message}\n",
        }),
        must(me, "POST", f"/spaces/{sid}/skills", {
            "name": "发版说明写作", "description": "按用户能感知的变化写发版说明",
            "content": "# 发版说明\n\n只写用户能感知的变化，按新增 / 改进 / 修复分组。\n",
        }),
    ]

    def employee(name: str, description: str, instructions: str, skill: dict[str, Any], **extra: Any) -> dict[str, Any]:
        return must(me, "POST", f"/spaces/{sid}/employees", {
            "name": name, "engine": "codex", "model": model, "description": description,
            "instructions": instructions, "skill_ids": [skill["id"]], "access": "space", **extra})

    fe = employee("前端工程师", "负责官网页面、组件和交互", "改动前先说方案；交付时写清改前改后。", skills[0],
                  starters=[{"label": "评审首页文案", "prompt": "看一下官网首页文案大纲，提三条改进建议"}])
    be = employee("后端工程师", "负责会员积分接口和数据", "接口按「接口设计规范」来，附上示例请求和返回。", skills[1])
    qa = employee("测试工程师", "负责测试用例和发版检查", "列测试点时按「正常 / 边界 / 异常」分组。", skills[2])

    squad = must(me, "POST", f"/spaces/{sid}/squads", {
        "name": "官网改版小队", "leader_id": fe["id"],
        "description": "前端、后端、测试一起推进官网改版", "instructions": "队长先拆任务再分派，完成后 @ 验收人。",
    })
    for member_type, member_id, role in [("employee", be["id"], "接口"), ("employee", qa["id"], "测试"),
                                         ("member", my_id, "验收")]:
        must(me, "POST", f"/squads/{squad['id']}/members",
             {"member_type": member_type, "member_id": member_id, "role": role})

    labels = {name: must(me, "POST", f"/spaces/{sid}/labels", {"name": name, "color": color})["id"]
              for name, color in [("bug", "#ef4444"), ("功能", "#3b82f6"), ("体验", "#f59e0b"),
                                  ("性能", "#ec4899"), ("文档", "#6b7280"), ("前端", "#0ea5e9"), ("后端", "#8b5cf6")]}

    site = must(me, "POST", f"/spaces/{sid}/projects", {
        "title": "官网改版 2026 Q4", "description": "首页、产品页、价格页改版，11 月底上线。",
        "status": "in_progress", "priority": "high", "lead_type": "member", "lead_id": my_id,
        "start_date": "2026-10-08", "due_date": "2026-11-28",
    })
    points = must(me, "POST", f"/spaces/{sid}/projects", {
        "title": "会员积分系统", "description": "下单得积分、积分抵扣、积分明细。",
        "status": "planned", "priority": "medium", "lead_type": "employee", "lead_id": be["id"],
        "start_date": "2026-11-01", "due_date": "2026-12-31",
    })

    def issue(title: str, *, run: bool = False, **f: Any) -> dict[str, Any]:
        f["label_ids"] = [labels[n] for n in f.pop("labels", [])]
        return must(me, "POST", f"/spaces/{sid}/issues", {"title": title, **f, "suppress_run": not run})

    mine = {"assignee_type": "member", "assignee_id": my_id}
    parent = issue("官网首页改版", status="in_progress", priority="high", project_id=site["id"],
                   labels=["功能", "前端"], due_date="2026-11-20", **mine,
                   description="## 目标\n\n首页突出三个卖点，首屏加载控制在 2 秒内。\n\n- [x] 确定卖点\n- [ ] 文案\n- [ ] 视觉稿\n- [ ] 上线\n")
    issue("确定首页三个卖点", parent_id=parent["id"], status="done", priority="medium", labels=["文档"], **mine)
    issue("首页首屏图片压缩到 200KB 以内", parent_id=parent["id"], status="in_review", priority="high",
          labels=["性能", "前端"], assignee_type="employee", assignee_id=fe["id"])
    issue("首页改版的回归测试", parent_id=parent["id"], status="todo", priority="medium",
          labels=["功能"], assignee_type="squad", assignee_id=squad["id"])
    bug = issue("移动端价格页按钮被遮挡", status="in_progress", priority="urgent", project_id=site["id"],
                labels=["bug", "前端"], **mine, description="iPhone 13 上「立即购买」被底部导航挡住一半。")
    for title, f in [
        ("产品页加客户案例模块", dict(status="todo", priority="medium", labels=["功能"], project_id=site["id"])),
        ("价格页 A/B 测试方案", dict(status="backlog", priority="low", labels=["体验"], project_id=site["id"])),
        ("积分明细接口", dict(status="todo", priority="high", labels=["后端"], project_id=points["id"],
                         assignee_type="employee", assignee_id=be["id"])),
        ("积分抵扣规则评审", dict(status="backlog", priority="medium", labels=["文档"], project_id=points["id"], **mine)),
        ("旧版官网下线", dict(status="cancelled", priority="low", **mine)),
        ("等待法务确认隐私条款", dict(status="blocked", priority="medium", labels=["文档"], **mine)),
        ("上线后的埋点核对", dict(status="done", priority="low", labels=["功能"], **mine)),
    ]:
        issue(title, **f)

    # 真跑：两条任务（不挂仓库，走临时工位）
    copy_issue = issue("写一份官网首页的文案大纲", run=True, status="todo", priority="medium",
                       project_id=site["id"], labels=["文档"], assignee_type="employee", assignee_id=fe["id"],
                       description="围绕三个卖点（上手快、团队协作、数据安全）写首页文案大纲，直接回复在评论里，不要改文件。")
    api_issue = issue("设计积分明细接口的字段和分页", run=True, status="todo", priority="high",
                      project_id=points["id"], labels=["后端"], assignee_type="employee", assignee_id=be["id"],
                      description="按「接口设计规范」给出积分明细接口的请求参数、返回字段和一个示例，回复在评论里，不要改文件。")

    quiet = [fe["id"], be["id"], qa["id"]]

    def comment(issue_id: str, content: str, **f: Any) -> dict[str, Any]:
        return must(me, "POST", f"/issues/{issue_id}/comments", {"content": content, "suppress_employee_ids": quiet, **f})

    me_at = mention("member", my_id, my_name)
    root = comment(bug["id"], "复现了：iOS Safari 底部安全区没算进去。")
    comment(bug["id"], f"{me_at} 修复方案是给按钮容器加 env(safe-area-inset-bottom)。", parent_id=root["id"])
    comment(bug["id"], "已经提了修复，等测试回归。", type="progress_update")
    comment(parent["id"], f"图片压缩那条交给 {mention('employee', fe['id'], fe['name'])} 了，等评审。")

    autopilot = must(me, "POST", f"/spaces/{sid}/autopilots", {
        "title": "每周一需求周报", "execution_mode": "create_issue",
        "description": "每周一早上把上周新建和完成的任务汇总成一份周报。",
        "issue_title_template": "需求周报 {{date}}", "assignee_type": "employee", "assignee_id": qa["id"],
        "project_id": site["id"],
        "triggers": [{"kind": "schedule", "cron_expression": "0 9 * * 1", "timezone": "Asia/Shanghai",
                      "label": "每周一 9:00"}],
    })
    must(me, "POST", f"/autopilots/{autopilot['id']}/trigger", {})

    chat = must(me, "POST", f"/spaces/{sid}/chats", {"employee_id": be["id"], "title": "积分接口怎么分页"})
    must(me, "POST", f"/chats/{chat['id']}/messages",
         {"content": "积分明细接口用 cursor 分页还是页码分页好？用三句话说结论和理由，不要调用工具。", "locale": "zh-CN"})

    goals = seed_goals(me, sid, squad=squad, fe=fe, be=be, qa=qa,
                       site_issues=[parent["id"], bug["id"]])

    return {"space": {"id": sid, "route": f"#/team/{sid}/issues"}, "model": model,
            "issues_running": [copy_issue["identifier"], api_issue["identifier"]],
            "goals": {"route": f"#/team/{sid}/goals", **goals}}


def seed_goals(me: Node, sid: str, *, squad: dict[str, Any], fe: dict[str, Any], be: dict[str, Any],
               qa: dict[str, Any], site_issues: list[str]) -> dict[str, Any]:
    """目标（ADR-0036，五段）：一个小队负责的进行中目标（挂着官网任务，leader 真跑一轮），一个交给员工、还没开跑的目标。
    目标达成只由评估判，演示空间里不造已达成的目标。"""

    def goal(**body: Any) -> dict[str, Any]:
        return must(me, "POST", f"/spaces/{sid}/goals", {"token_budget": 2000000, **body})

    def quiet(goal_id: str) -> None:
        """只为凑状态建的目标不让负责人真跑：建好时排上的那次运行停掉。"""
        for run in must(me, "GET", f"/spaces/{sid}/runs?status=active"):
            if run.get("goal_id") == goal_id:
                must(me, "POST", f"/runs/{run['id']}/cancel", {})

    site = goal(
        title="官网改版 11 月底上线", owner_type="squad", owner_id=squad["id"], due_date="2026-11-28",
        description="新官网按时上线，并且比旧版更快、移动端没有严重问题。",
        scope="官网仓库的 web/ 目录；旧版 legacy/ 只读",
        constraints="不引入新的 UI 组件库\n不改后端接口",
        done_when="首页、产品页、价格页三个核心页面都已上线到预发\n移动端 Lighthouse 首屏加载时间 ≤ 2 秒\n"
                  "移动端严重缺陷为 0（缺陷列表里没有 urgent 级的移动端 bug）",
        stop_if="要改后端接口才能完成\n要下掉旧版里还有流量的页面")
    for issue_id in site_issues:
        must(me, "PATCH", f"/issues/{issue_id}", {"goal_id": site["id"]})
    must(me, "POST", f"/goals/{site['id']}/comments", {
        "content": "价格页优先级往前提，11 月中要给销售演示。移动端的两个严重缺陷先修。"})

    points = goal(
        title="会员积分系统年底上线", owner_type="employee", owner_id=be["id"], due_date="2026-12-31",
        description="下单得积分、积分抵扣、积分明细三块能力上线。",
        scope="积分服务仓库", constraints="接口按「接口设计规范」来\n不直接改订单库的表结构",
        done_when="下单得积分、积分抵扣、积分明细三个接口上线，接口文档里有示例请求和返回\n积分对账差异为 0 笔",
        stop_if="要改订单库的表结构")
    quiet(points["id"])

    return {"site": site["id"], "points": points["id"]}


def main() -> None:
    cp = Cp()
    me = cp.login()
    old = find_space(me)
    if old and "--reset" not in sys.argv[1:]:
        print(json.dumps({"exists": {"id": old["id"], "route": f"#/team/{old['id']}/issues"}}, ensure_ascii=False))
        return
    if old:
        drop(cp, me, old)
    print(json.dumps(seed(me), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
