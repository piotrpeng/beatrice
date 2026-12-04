---
id: collaboration
title: Collaboration mode (lead + workers)
summary: Turn on Collab to bring one or more worker agents in beside your session and delegate tasks to them.
---
<!-- Modified by the Kwork project. -->

Collaboration ("协同" / Collab) lets one session — the **lead** — bring in one or more **worker** agents to run alongside it (a "team"). The lead delegates tasks to workers through a built-in MCP, and you can watch and steer each worker.

**Turning it on:**

- In any session, open the composer's **+** menu and choose **Collaboration mode**. You can also choose it before sending the first message of a new task.
- Pick the first worker's **engine** (Claude Code or Codex) and optionally its role / model / effort / an initial task. Lead and workers don't have to use the same engine. If you have not chosen a Worker permission before, the initial default is **Full access** — it is a selectable default, not a fixed mode. You can choose **Auto-review** instead. Once you create a Worker with either mode, Kwork remembers that choice for the next Worker instead of replacing it with the product default.
- Start. This creates the team plus that first worker.

**Adding more workers:**

- From the collaboration tab's worker list, use **Create new worker** (+) to add more.
- Default limits are a **soft cap of 5** and a **hard cap of 8** workers per lead — you'll see a warning past the soft cap, and creation is blocked at the hard cap.

**While collaborating:**

- Each worker is a full session with its own history, engine, tools, working directory, and model. **Full access** skips routine approvals; **Auto-review** lets safe work proceed automatically while higher-risk actions may still be denied or require confirmation. The Worker creation panel remembers your last permission choice alongside its Agent and model preferences. The same remembered choice is used when an agent tool creates a Worker; an explicit `start_team` permission updates that shared choice. Raising it from Auto-review to Full access waits for your confirmation first; cancelling or letting the confirmation time out leaves the preference and team unchanged. Changing it does not affect the lead or workers that already exist. Workers inherit the lead's working directory by default (or share the worktree when the lead uses one).
- A worker's model defaults to your last new-session choice, falling back to the lead's model.
- Only one worker is **focused** (shown) at a time — switch between them with the worker tabs / dropdown. You can intervene in any worker directly, and archive workers individually.

**Turning it off:**

- Closing collab **confirms with you first** (in-progress work is lost), then ends the workflow and archives **all** the team's workers. The conversation history stays searchable.

**Notes:**

- Lead and workers all run on Kwork Server and share the lead's workspace, so a team's work shows up in your usage like any other session. A worker can't start its own sub-collab (no nesting).
- A lead can have only **one active collaboration workflow** at a time. If you have two clients open on the same account (e.g. dev + release) and start collab on the same session in both, the second fails with "开启协同失败" because a workflow is already active — close one client or end the existing collab.
