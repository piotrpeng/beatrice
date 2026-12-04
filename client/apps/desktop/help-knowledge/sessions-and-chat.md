---
id: sessions-and-chat
title: Sessions and the chat thread
summary: Create sessions, send / stop / queue messages, clear context, and switch between sessions in the sidebar.
---
<!-- Modified by the Kwork project. -->
Each **session** is a persistent chat thread driven by one agent. All your chats live as sessions in the left sidebar.

**Starting a session:**

- Click **+ New** at the top of the sidebar.
- Pick a workspace for code work (the directory on Kwork Server the agent works in).
- Pick a model in the composer toolbar if you want something other than the default.
- Type your first message and send.

**During a turn:**

- While the agent is replying, **Send** becomes **Stop** — click it to interrupt the current turn cleanly.
- You can keep typing while the agent is busy — follow-ups are **queued** in order and sent one after another when the previous turn finishes.

**Chat controls:**

- **`/clear`** — clears the current session's conversation context in place (resets messages and state without creating or switching to a new session). The session itself stays in the sidebar; only its content is wiped.
- **`/compact`** — ask the agent to summarize and compress earlier turns into a shorter context.
- **Edit** — you can edit your **last** user message. Doing so **rewinds** the conversation: it drops that message and everything after it, then resends your edited message. Files on Server are not rolled back — only the conversation is rewound.

**Switching between sessions:**

- Click any session in the sidebar to switch to it. State is persisted — each session remembers its model, workspace, attachments, etc.
- Keep **unrelated tasks in separate sessions** — sharing one session for everything dilutes the agent's context and confuses it.

**Notes:**

- The agent runs on **Kwork Server**; the session list itself is stored locally on this desktop, per signed-in user. It doesn't sync to another machine automatically, but the workspace and its files do follow your account.
- A session is driven by **one engine** — Claude Code or Codex — chosen when you create it and switchable later. Both run on Kwork Server against the same workspace.
