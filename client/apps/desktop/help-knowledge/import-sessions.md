---
id: import-sessions
title: Importing existing CLI conversations
summary: Scan Claude Code / Codex chat history on this computer and import it into Kwork, mapping each project onto a Server workspace.
tab: import
---
<!-- Modified by the Kwork project. -->
If you already have Claude Code or Codex conversations on this computer (from the CLIs), **Settings > Session Import** brings them into Kwork so they show up in the sidebar alongside your other sessions.

**Importing:**

- Open Settings > Session Import. It scans the standard Claude Code / Codex locations **on this computer**; click **Scan** to re-run it.
- Filter the results by **source** (Claude Code / Codex) and by **placement** (by project, or free-form chats not tied to a project).
- **Pick a target workspace for each project.** Imported sessions have to land in a **Kwork Server workspace**, because that's where the agent works. When a local project folder's name matches an existing workspace (`…/kwork` → workspace `kwork`), it is preselected for you; otherwise pick one yourself. Free-form chats go to the default workspace.
- Tick what you want and click **Import**. Import stays disabled until every selected project has a workspace.

**Notes:**

- Importing is **one-way and non-destructive** — the originals on disk stay put and nothing is synced back. Re-importing the same session is a no-op.
- Only the conversation is imported, not the code. If the project's files aren't in the target workspace yet, upload them first (see the Workspaces topic).
- Imported threads can be continued like any other Kwork session; they run with your usual model and permission settings.
