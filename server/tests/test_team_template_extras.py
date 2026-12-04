"""跨空间安装团队快捷操作、共享视图和本地绑定，校验实际写入的引用及撤销。"""
import json

from test_team_templates import Env, env  # noqa: F401 (shared fixture)


def test_view_maps_actor_project_label_and_property_ids(env: Env):
    def create(space, path, **fields):
        return env.req("POST", f"/spaces/{space}/{path}", json=fields)

    src_label = create(env.src, "labels", name="Release", color="#123456")["id"]
    src_emp = create(env.src, "employees", name="QA", engine="codex", model="m1", access="space")["id"]
    dst_emp = create(env.dst, "employees", name="Reviewer", engine="codex", model="m1", access="space")["id"]
    src_project = create(env.src, "projects", title="Source")["id"]
    dst_project = create(env.dst, "projects", title="Local")["id"]

    def make_property(space, option_id):
        return create(space, "properties", name="Stage", type="select",
                      config={"options": [{"id": option_id, "name": "Gate", "color": "#333333"}]})["id"]

    src_prop = make_property(env.src, "old_option")
    dst_prop = make_property(env.dst, "new_option")
    src_view = create(env.src, "issue-views", name="Pending QA", shared=True, config={
        "filters": {"status": ["in_review"], "creator": [f"member:{env.bob['id']}"],
                    "assignee": [f"employee:{src_emp}"], "label": [src_label], "project": [src_project],
                    "property": {src_prop: ["old_option", "__none__"]}},
        "mode": "table", "columns": ["title", f"property:{src_prop}"], "card_property_ids": [src_prop],
        "column_widths": {f"property:{src_prop}": 120}, "sort": f"property:{src_prop}"})["id"]
    qa = create(env.src, "quick-actions", name="Review", prompt="Review this task", target_type="employee",
                target_id=src_emp, visibility="public")["id"]
    publish = {"name": "Release", "view_ids": [src_view], "quick_action_ids": [qa], "employee_ids": [src_emp]}
    missing = env.call("POST", f"/spaces/{env.src}/templates", json=publish)
    assert missing.json()["code"] == "template_incomplete", missing.text
    tpl = create(env.src, "templates", **publish, label_ids=[src_label])
    content = env.req("GET", f"/templates/{tpl['id']}")["content"]
    for source_id in (env.bob["id"], src_project, src_label, src_prop, src_emp, "old_option"):
        assert source_id not in json.dumps(content)

    items = env.items(tpl["id"])
    preview = env.req("POST", f"/templates/{tpl['id']}/preview", json={"space_id": env.dst})
    view = next(i for i in preview["items"] if i["kind"] == "view")
    assert set(view["needs"]) == {content["employees"][0]["key"], content["labels"][0]["key"]}
    bindings = {b["key"]: {"project": dst_project, "member": env.carol["id"], "property_select": dst_prop}[b["kind"]]
                for b in view["bindings"]}
    items[content["employees"][0]["key"]] = {"action": "use", "id": dst_emp}
    items[view["key"]]["bindings"] = bindings
    install = {"space_id": env.dst, "items": items}
    project_slot = next(b["key"] for b in view["bindings"] if b["kind"] == "project")
    bindings[project_slot] = src_project
    assert env.call("POST", f"/templates/{tpl['id']}/install", json=install).status_code == 400
    bindings[project_slot] = dst_project
    out = env.req("POST", f"/templates/{tpl['id']}/install", json=install)
    dst_label = out["created"]["labels"][0]["id"]
    action, = env.req("GET", f"/spaces/{env.dst}/quick-actions")
    assert (action["target_id"], action["prompt"]) == (dst_emp, "Review this task")
    saved, = env.req("GET", f"/spaces/{env.dst}/issue-views")
    assert saved["shared"]
    config = saved["config"]
    assert config["filters"] == {"status": ["in_review"], "creator": [f"member:{env.carol['id']}"],
                                 "assignee": [f"employee:{dst_emp}"], "label": [dst_label], "project": [dst_project],
                                 "property": {dst_prop: ["new_option", "__none__"]}}
    assert config["column_widths"] == {f"property:{dst_prop}": 120}
    assert config["columns"] == ["title", f"property:{dst_prop}"]
    assert config["card_property_ids"] == [dst_prop]
    assert config["sort"] == f"property:{dst_prop}"
    env.req("PATCH", f"/issue-views/{saved['id']}", json={"expected_revision": 1, "name": "Keep"})
    undo = env.req("POST", f"/template-installs/{out['install_id']}/undo")
    assert {r["id"] for r in undo["kept"]} == {saved["id"], dst_label}
    assert {r["id"] for r in undo["removed"]} == {action["id"]}


def test_private_and_archived_content_cannot_publish(env: Env):
    base = f"/spaces/{env.src}"
    private = env.req("POST", base + "/quick-actions", json={"name": "Private", "visibility": "private",
                                                             "prompt": "Personal note"})
    archived = env.req("POST", base + "/quick-actions", json={"name": "Archived", "prompt": "Old"})
    env.req("PATCH", f"/quick-actions/{archived['id']}", json={"status": "archived"})
    view = env.req("POST", base + "/issue-views", json={"name": "Personal", "shared": False, "config": {}})
    label = env.req("POST", base + "/labels", json={"name": "Skill", "resource_type": "skill", "color": "#333333"})
    for key, row in [("quick_action_ids", private), ("quick_action_ids", archived),
                     ("view_ids", view), ("label_ids", label)]:
        assert env.call("POST", base + "/templates", json={"name": "test", key: [row["id"]]}).status_code == 400


def test_view_uses_custom_status_created_with_workflow(env: Env):
    base = f"/spaces/{env.src}"
    wf = env.req("POST", base + "/workflows", json={"name": "Release", "steps": [
        {"new_status": {"name": "Stakeholder review", "category": "started"}, "handler": {"type": "none"}}]})
    source = next(s["status_key"] for s in wf["steps"] if s["status_key"] not in ("backlog", "todo", "done", "cancelled"))
    env.req("POST", f"/spaces/{env.dst}/statuses", json={"key": source, "name": "Local gate", "category": "started"})
    view = env.req("POST", base + "/issue-views", json={"name": "Review", "shared": True,
                       "config": {"filters": {"status": [source]}, "hidden_statuses": [source]}})
    tpl = env.req("POST", base + "/templates", json={"name": "Kit", "workflow_ids": [wf["id"]], "view_ids": [view["id"]]})
    items = env.items(tpl["id"])
    out = env.req("POST", f"/templates/{tpl['id']}/install", json={"space_id": env.dst, "items": items})
    installed_wf = env.req("GET", f"/workflows/{out['created']['workflows'][0]['id']}")
    installed, = env.req("GET", f"/spaces/{env.dst}/issue-views")
    local_status, = installed["config"]["filters"]["status"]
    assert local_status != source
    assert local_status in [s["status_key"] for s in installed_wf["steps"]]
    assert installed["config"]["hidden_statuses"] == [local_status]


def test_skill_labels_travel_with_skill_and_undo_follows_actual_usage(env: Env):
    source = f"/spaces/{env.src}"
    skill = env.req("POST", source + "/skills", json={"name": "review"})["id"]
    label_ids = []
    for name in ("Release", "Review"):
        label = env.req("POST", source + "/labels", json={"resource_type": "skill", "name": name,
                                                          "color": "#125678", "description": "Team standard"})
        label_ids.append(label["id"])
        env.req("POST", f"/skills/{skill}/labels", json={"label_id": label["id"]})
    task_label = env.req("POST", source + "/labels", json={"resource_type": "issue", "name": "Release",
                                                           "color": "#333333"})["id"]
    publish = {"name": "Release team", "skill_ids": [skill], "label_ids": [task_label]}
    missing = env.call("POST", source + "/templates", json=publish)
    assert (missing.status_code, missing.json()["code"]) == (400, "template_incomplete")
    assert {(r["kind"], r["id"], r["required_by"]["id"]) for r in missing.json()["data"]["missing"]} == {
        ("skill_label", label_id, skill) for label_id in label_ids}

    tpl = env.req("POST", source + "/templates", json={**publish, "skill_label_ids": label_ids})
    skill_key = tpl["content"]["skills"][0]["key"]
    snapshots = tpl["content"]["skill_labels"]
    assert {s["name"] for s in snapshots} == {"Release", "Review"}
    assert set(tpl["content"]["skills"][0]["label_keys"]) == {s["key"] for s in snapshots}
    assert set(tpl["needs"][skill_key]) == {s["key"] for s in snapshots}
    assert not any(source_id in json.dumps(tpl["content"]) for source_id in label_ids)

    result = env.req("POST", f"/templates/{tpl['id']}/install",
                     json={"space_id": env.dst, "items": env.items(tpl["id"])})
    made = result["created"]
    installed_skill = made["skills"][0]["id"]
    label_by_name = {s["name"]: s["id"] for s in made["skill_labels"]}
    attached = env.req("GET", f"/skills/{installed_skill}/labels")
    assert {(s["id"], s["resource_type"], s["color"], s["description"]) for s in attached} == {
        (local_id, "skill", "#125678", "Team standard") for local_id in label_by_name.values()}
    assert made["labels"][0]["name"] == "Release" and made["labels"][0]["id"] not in label_by_name.values()

    other_skill = env.req("POST", f"/spaces/{env.dst}/skills", json={"name": "other"})["id"]
    env.req("POST", f"/skills/{other_skill}/labels", json={"label_id": label_by_name["Review"]})
    undone = env.req("POST", f"/template-installs/{result['install_id']}/undo")
    assert {i["id"] for i in undone["kept"]} == {label_by_name["Review"]}
    assert {i["id"] for i in undone["removed"]} == {installed_skill, made["labels"][0]["id"], label_by_name["Release"]}
    assert [i["id"] for i in env.req("GET", f"/skills/{other_skill}/labels")] == [label_by_name["Review"]]


def test_skill_label_reuse_requires_matching_type_and_space(env: Env):
    def label(space, kind):
        return env.req("POST", f"/spaces/{space}/labels", json={
            "name": "Review", "color": "#123456", "resource_type": kind})["id"]

    src_label = label(env.src, "skill")
    dst_label = label(env.dst, "skill")
    dst_task_label = label(env.dst, "issue")
    src_skill = env.req("POST", f"/spaces/{env.src}/skills", json={"name": "review"})["id"]
    env.req("POST", f"/skills/{src_skill}/labels", json={"label_id": src_label})
    publish = {"name": "reviewers", "skill_ids": [src_skill], "skill_label_ids": [src_label]}
    invalid = env.call("POST", f"/spaces/{env.src}/templates", json={**publish, "skill_label_ids": [dst_label]})
    assert (invalid.status_code, invalid.json()["code"]) == (400, "template_invalid")
    tpl = env.req("POST", f"/spaces/{env.src}/templates", json=publish)
    preview = env.req("POST", f"/templates/{tpl['id']}/preview", json={"space_id": env.dst})
    [slot] = [i for i in preview["items"] if i["kind"] == "skill_label"]
    assert slot["existing_id"] == dst_label
    assert [i["id"] for i in preview["existing"]["skill_label"]] == [dst_label]
    items = env.items(tpl["id"])
    path = f"/templates/{tpl['id']}/install"
    for invalid_id in (dst_task_label, src_label):
        items[slot["key"]] = {"action": "use", "id": invalid_id}
        bad = env.call("POST", path, json={"space_id": env.dst, "items": items})
        assert (bad.status_code, bad.json()["code"]) == (400, "template_invalid")
    items[slot["key"]] = {"action": "skip"}
    missing = env.call("POST", path, json={"space_id": env.dst, "items": items})
    assert (missing.status_code, missing.json()["code"]) == (400, "template_dependency_skipped")
    items[slot["key"]] = {"action": "use", "id": dst_label}
    result = env.req("POST", path, json={"space_id": env.dst, "items": items})
    assert result["created"]["skill_labels"] == []
    local_skill = result["created"]["skills"][0]["id"]
    assert [i["id"] for i in env.req("GET", f"/skills/{local_skill}/labels")] == [dst_label]
    undone = env.req("POST", f"/template-installs/{result['install_id']}/undo")
    assert [i["id"] for i in undone["removed"]] == [local_skill]
    assert [i["id"] for i in env.req("GET", f"/spaces/{env.dst}/labels?resource_type=skill")] == [dst_label]

    # 复用本地 Skill 时，保留本地的标签，模板自带的标签可以跳过。
    local = env.req("POST", f"/spaces/{env.dst}/skills", json={"name": "local-review", "content": "Local rules"})
    env.req("POST", f"/skills/{local['id']}/labels", json={"label_id": dst_label})
    employee = env.req("POST", f"/spaces/{env.src}/employees", json={
        "name": "Reviewer", "engine": "claude", "model": "m1", "skill_ids": [src_skill]})
    updated = env.req("POST", f"/templates/{tpl['id']}/versions", json={**publish, "employee_ids": [employee["id"]]})
    skill_key = updated["content"]["skills"][0]["key"]
    items = env.items(tpl["id"], **{skill_key: {"action": "use", "id": local["id"]}, slot["key"]: {"action": "skip"}})
    result = env.req("POST", path, json={"space_id": env.dst, "items": items})
    assert result["created"]["skills"] == [] and result["created"]["skill_labels"] == []
    reviewer = result["created"]["employees"][0]["id"]
    assert [s["id"] for s in env.req("GET", f"/employees/{reviewer}")["skills"]] == [local["id"]]
    assert env.req("GET", f"/skills/{local['id']}")["content"] == "Local rules"
    assert [i["id"] for i in env.req("GET", f"/skills/{local['id']}/labels")] == [dst_label]


def test_reuse_of_employee_and_workflow_ignores_their_source_dependencies(env: Env):
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    base = f"/spaces/{env.dst}"
    lead = env.req("POST", base + "/employees", json={"name": "Local lead", "engine": "claude", "model": "m1"})
    worker = env.req("POST", base + "/employees", json={"name": "Local builder", "engine": "codex", "model": "m1"})
    squad = env.req("POST", base + "/squads", json={"name": "Local team", "leader_id": lead["id"]})
    wf = env.req("POST", base + "/workflows", json={"name": "Local workflow", "steps": [{
        "status_key": "in_progress", "handler": {"type": "employee", "id": worker["id"]}}]})
    items = env.items(tpl["id"], s1={"action": "skip"}, e1={"action": "use", "id": lead["id"]},
                      e2={"action": "skip"}, q1={"action": "use", "id": squad["id"]},
                      w1={"action": "use", "id": wf["id"]})
    result = env.req("POST", f"/templates/{tpl['id']}/install", json={"space_id": env.dst, "items": items})
    assert {kind for kind, rows in result["created"].items() if rows} == {"autopilots"}
    ap = env.req("GET", f"/autopilots/{result['created']['autopilots'][0]['id']}")
    assert ap["assignee_id"] == squad["id"]
    assert env.req("GET", f"/employees/{lead['id']}")["skills"] == []
    assert [m["member_id"] for m in env.req("GET", f"/squads/{squad['id']}/members")] == [lead["id"]]
    assert env.req("GET", f"/workflows/{wf['id']}")["steps"] == wf["steps"]
