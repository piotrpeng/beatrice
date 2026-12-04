---
id: memory
title: Memory across conversations
summary: The Kwork master switch turns on shared cross-agent memory (default on); when off, each agent (Claude Code, Codex, Pi) uses its own native memory — all in Settings > Personalization > Memory.
tab: personalization
---
<!-- Modified by the Kwork project. -->
Memory lets the agents carry context across your conversations — facts about you, your projects, and how you like to work. There are two kinds, and one master switch chooses between them.

**Where it lives:**

- Settings > Personalization > Memory.

**The Kwork master switch (default ON):**

- Turning **Kwork** on enables a **shared memory** scoped to each working directory — every session in the same directory draws on the same memory.
- While it's on, the per-agent native toggles below are **disabled / grayed out**, because the shared memory supersedes them.
- It's **on by default** for new installs.

**Per-agent native memory (used when the master switch is OFF):**

- When Kwork is off, each agent falls back to **its own native memory** — so turning the master off does not mean "no memory," it means every agent remembers things its own way, in its own place.
- Each agent has its own toggle (Claude Code, Codex, Pi), interactive only while the master switch is off. Claude Code keeps its notes under its own config directory; Codex keeps its under `<CODEX_HOME>/memories/`.

**Resetting:**

- **Per-agent reset** clears a single agent's native memory.
- **Reset all Kwork memory** clears the shared cross-agent memory for every working directory.
- A section-level **reset to defaults** restores the switches themselves.
- Resets ask for confirmation and aren't undoable.

**What memory is, what it isn't:**

- It's the agents' **long-term memory across sessions** — notes about you and your projects.
- It's **not** the in-session chat history (that's always persisted to the session itself).
- It's **not** your Personalization custom instructions (those are standing instructions you write; memory is what the agents record about you).

**Notes:**

- Changes take effect on the **next** chat / agent turn — toggling mid-conversation doesn't retroactively scrub current context.
- Memory is stored locally and does not migrate if you change machines or wipe the app's user data.
