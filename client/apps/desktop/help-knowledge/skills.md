---
id: skills
title: Skills (reusable agent capabilities)
summary: Skills are folders with a SKILL.md that become "/" slash commands; import them from the Skills page into your Kwork Server account.
---
<!-- Modified by the Kwork project. -->
Skills are reusable agent capabilities you package as a folder and load into your sessions. They're managed on the same page as Plugins — **Skills** and **Plugins** are two tabs of one management surface.

**Where skills live:**

- Skills live in **your Kwork Server account**, because that's where the agent runs — so they're available from any machine you sign in from.
- Global (available to every session): the shared skills root `~/.agents/skills/<name>/` in your Server home. **Both engines read this one**, so a skill installed there works in Claude Code and Codex alike.
- Each engine also has its own directory — `~/.claude/skills/` for Claude Code, `~/.codex/skills/` for Codex. A skill in one of those is visible to that engine only.
- Claude Code additionally picks up `~/.claude/commands/`. Those are Claude's own slash-command format; Codex has no equivalent and never sees them.
- Project-scoped (only inside one workspace): the same layout under `<workspace>/`.
- Each skill is its own folder with a required `SKILL.md` at the root (the prompt / spec the agent reads). Sibling files and subfolders in that folder are also visible to the agent.

**Importing a skill:**

- On the Skills page, use **Import skill** (top-right) to pick a skill **folder** or a packaged skill **file** from this desktop; it is uploaded to your Server account.
- The skill must have a `SKILL.md` whose YAML frontmatter includes non-empty `name` and `description` fields; `name` must match `^[a-z0-9-]{1,200}$`.
- You then choose where to install: global, or a specific project. Kwork reads the name and description from the file automatically.
- Imported skills can be uninstalled from the detail page.

**Using an installed skill:**

- Type `/` in the composer to open the slash-command palette; your installed skills show up there alongside built-in and agent commands. Pick one to run it.
- The palette lists what the **session's engine** can actually read. Switching a session from Claude Code to Codex (or back) can therefore change which skills are offered.

**Notes:**

- A skill folder without a `SKILL.md` at its root won't be picked up (lowercase `skill.md` is also accepted).
- Importing a packaged skill **folder or zip** puts it in the shared root, so both engines get it. Importing a single bare `SKILL.md` file does not — that one lands in Claude Code's own directory and stays invisible to Codex. Import the folder if you want it available to both.
- Project-scoped skills only show up in sessions whose workspace matches — useful for skills tied to one repo's conventions.
- Editing files inside an installed skill folder takes effect on the next session start; you don't need to reinstall.
- There is no public skill marketplace in this build — skills come from files you import (or ones the agent writes into the skills folder for you).
