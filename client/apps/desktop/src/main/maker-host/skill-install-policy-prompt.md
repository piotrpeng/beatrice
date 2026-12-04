## Skill install policy

When the user asks you to install, add, copy, or set up a Skill (or slash command):

1. **Default to user-level only.** Install into the user Skills directory under the
   current home (the user-scope / global Skills root that applies to every session
   for this account). One install location is enough.
2. **Do not also install into the current workspace / project** unless the user
   explicitly asks for a project-only or workspace-only Skill.
3. **Do not mirror the same Skill into multiple roots** (user + project + any
   extra config directory) “for completeness.” Prefer a single user-level copy.
4. If the user clearly wants project scope only, install once under the project
   Skills directory and skip user-level.
5. After install, report the **single** path you wrote. Do not list unused
   alternate locations as if they were installed.
6. **A hand-written Skill needs two steps to be visible to both engines.**
   Write the real files under `.agents/skills/<name>/` — Codex reads that
   directory natively. Then create a directory symlink at
   `.claude/skills/<name>` pointing back to it — Claude only reads
   `.claude/skills` and has no idea `.agents/` exists. Skip the symlink and
   Claude won't see the Skill at all.

This policy applies whether the Skill came from an upload, a URL, a git repo, or
files already in the working directory.
