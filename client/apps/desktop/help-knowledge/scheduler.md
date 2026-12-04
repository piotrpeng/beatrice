---
id: scheduler
title: Scheduling automated tasks
summary: Run a prompt automatically on a schedule (recurring or one-off) against a chosen working directory.
---
<!-- Modified by the Kwork project. -->
The Scheduler runs prompts for you on a schedule — recurring (cron-style) or one-off (a specific time).

**Creating a task:**

- Open the Scheduler.
- Give the task a **prompt** (what the agent should do), a **workspace** (where it runs), and a **schedule** — recurring (interval / cron) or one-time (specific datetime).
- Pick which **engine** runs it (Claude Code or Codex) plus the model / mode you want. The model list and the permission modes change with the engine.
- The workspace must be a **Kwork Server workspace**. SSH projects can't be scheduled — the task is rejected rather than run in the wrong place.
- Save. The task fires according to its schedule.

**Managing existing tasks:**

- Edit (prompt, schedule, working directory).
- **Pause / resume** without losing the task definition.
- Delete.

**Run history:**

- Each task tracks its past runs — when it fired, whether it succeeded, the resulting session (you can open it to see what the agent did).

**Notes:**

- The task only fires while this desktop app is running — the schedule is kept locally, not on Server. Closing the app means tasks won't fire until you reopen it. (The run itself still happens on Server, like any session.)
- Tasks run as normal sessions under the hood; you can find their resulting sessions in the sidebar (often grouped by the scheduler).
- If you have two instances open on the same account (e.g. dev + release), they coordinate so a due task fires only once — you won't get duplicate runs.
- A failing task shows the failure in run history but doesn't auto-pause itself — you may want to disable a chronically failing task manually.
