---
id: team-mode
title: Team mode — getting started with digital employees
summary: Create a team space, add a digital employee, hand it issues, review its work in comments, and grow the team with squads, skills and autopilots.
---
**Team mode** (团队) is where people and **digital employees** (数字员工) work together on **issues** (任务) inside a **team space** (团队空间). A digital employee is a member that can be assigned issues, @mentioned and chatted with; it runs unattended on Kwork Server under its own account, so it keeps working after you close the desktop. Solo mode (个人) is your own sessions and is unchanged.

**1. Enter Team and create a team space:**

- Click the mode switcher at the top of the sidebar and choose **New team space**. The first time (when you have no team space yet) a short guide walks you through: about you → team space → first digital employee → first issue. Every step can be skipped.
- A team space needs a **name** and a **URL** slug (the slug can't be changed later); issue numbers use its prefix, e.g. `ACME-1`.
- "About you" answers are saved to **Settings → Personal → Profile → About you**. The digital employees you own read it on every run; edit it any time.

**2. Create your first digital employee:**

- Go to **Digital employees → New digital employee**. Choose **Start blank** (fill in the form) or **Draft with AI** (describe the role, review the draft).
- Pick the **engine and model** (Claude Code or Codex, from the Server model catalog) and write **instructions**: what it is responsible for and what it must not do. Instructions are sent on every run.
- **Access** decides who can make it work: **Only me** (default), **Specific people**, or **Entire team space**.

**3. Hand it the first issue:**

- Press `C` or click **New issue**, describe the outcome you want, and set the digital employee as the **assignee**. Write intent and boundaries; leave the how to it.
- It starts right away: the status moves to **In Progress**, a "working" badge appears on the issue, and the **execution log** on the right shows every step (commands, files read and edited). Its progress and results come back as comments.
- When it's done it sets **In Review** and you get an **Inbox** notification. **Done** is left for a person to confirm — one run finishing doesn't close the issue.

**4. Review and iterate in comments:**

- Reply in the issue's comments. **@mention** a digital employee to start a run for it; a plain reply goes to whoever you replied to, then to the thread's participants, then to the assignee. Start a comment with `/note` to wake nobody.
- Use **Ask** in the issue header for a private chat with an employee about this issue, or **Chat** in the sidebar for a one-to-one conversation.
- When the same correction keeps coming up, write it into the employee's **instructions** instead of repeating it in every issue.

**5. Grow the team:**

- Add more employees with different engines or models — e.g. a reviewer that only reads and comments. @mention it on the same issue for a fresh pair of eyes.
- **Squads** group employees (and people) under a **leader** employee. Assign an issue to the squad and the leader delegates, follows up and reports back.
- **Skills** are reusable know-how packs (a `SKILL.md` plus files) you attach to employees so several of them share one way of working.
- **Projects** group issues and their resources: an **AWB project** (a folder in the employee's workspace, cloned from Git, uploaded or empty) or an **SSH project** (`ssh://host/dir`, operated through the SSH tools).
- **Autopilots** create issues or run employees on a schedule or from a webhook.

**Working with issue lists:**

- Lists, boards, tables, swimlanes and Gantt all open an issue's full page on click. **Shift+click** an issue, or hover it and press **Space**, to open it in a **side peek** over the list — change properties and comment without leaving the view. `J`/`K` or ↑/↓ step through issues, `H`/`L` or ←/→ move between board columns, `Esc` closes.
- **Settings → Personal → Preferences → Clicking a card or row opens** switches the plain click to the side peek (Shift+click then opens the full page). This is saved on this computer.
- **Members** are added from existing Kwork users in **Settings → Members**; roles (owner / admin / member) only govern space settings — who can run an employee is its Access.
