---
id: getting-started
title: Getting started with Kwork
summary: Create a session, pick a workspace, send your first prompt, and iterate. The agent runs on Kwork Server, not on this desktop.
---
<!-- Modified by the Kwork project. -->
Kwork is a desktop app for working with AI coding agents (Claude Code and Codex). The agent does **not** run on this computer — it runs on **Kwork Server**, on files that live in your Server workspace. This desktop app is the interface.

**Your first session:**

- Click **+ New** at the top of the left sidebar.
- For code work, pick a **workspace** — that's the directory on Server where the agent reads and writes. Upload a local folder if you don't have one yet (see the Workspaces topic).
- Optionally pick a **model** in the composer toolbar.
- Type your goal and send.

**Iterating:**

- A session is a persistent chat thread: ask, review the result, then ask the next thing.
- While the agent is replying, the **Send** button becomes **Stop** — click it to interrupt. You can keep typing in the meantime; follow-ups queue up and send in order.
- Type `/` in the composer to open the slash-command palette (see the Commands topic).

**Organizing:**

- All sessions are listed in the left sidebar (see the Sidebar topic). Switch between them by clicking; each session remembers its model and workspace.
- Keep unrelated tasks in **separate** sessions — sharing one session for everything dilutes context.

**About agents:**

- Two engines are available: **Claude Code** and **Codex**. Pick one when you create the session; you can switch a session's engine later from the composer.
- Both run on Kwork Server against the same workspace, and both draw on the same account allowance — the choice is about which agent you want doing the work, not about where it runs.

**Tone tip:**

- Describe the goal and context first, then what result you want. That works better than a single short command. The agent responds well to "here's what I'm trying to do, here are the constraints, here's what 'done' looks like".
