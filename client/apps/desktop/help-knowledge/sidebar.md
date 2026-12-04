---
id: sidebar
title: Finding and organizing sessions
summary: Browse, group, filter, sort, search, and pin sessions or projects in the left sidebar.
---
<!-- Modified by the Kwork project. -->

The left sidebar lists your sessions. It's the main way to navigate and organize. The **Organize sidebar** menu holds grouping, sorting, filters, and display options — open it from the sliders icon on the **All sessions** header, or right-click any blank area of the sidebar.

**Grouping (independent checkboxes, freely combinable):**

- **Group by project** (default on) — sessions with a project fold into project rows; project rows and stray chats compete for position on the same timeline (a chat active two minutes ago sorts above a project last touched yesterday). Turn it off for a flat list.
- **Group chats together** (default on) — collects projectless sessions into one collapsible **Chat** group instead of interleaving them.
- Grouping **by date** has been removed.

**Sorting:**

- **By time** (default) — one activity timeline for the whole list, most recent first. There is no oldest-first option.
- **Priority** — four tiers, same as Codex: sessions waiting on you (pending reply / approval / error) first, then finished-unread sessions, then running sessions, then the rest by time. A project row inherits the highest priority among its sessions. Unread state is in-memory: after a restart most sessions fall back to time order.
- **Manual** — drag project rows to set a persistent custom order. Manual order covers **project rows only**; stray chats and the Chat group always follow by recency. Dragging a project in any other sort mode automatically switches to Manual.
- Sorting **alphabetically** and **oldest first** have been removed.

**Filters (one row that opens a submenu):**

- **Status** — active / archived / all.
- **Project** — multi-select working directories, or "all".
- **Agent** — Claude Code / Codex / all.
- **Recent activity** — last 1 day / 3 days / 7 days / 30 days / all.
- A **Reset filters** action at the bottom clears all four at once. Filters do **not** apply to the Pinned section.

**Display:**

- The main list has **Text** (compact single row) and **List** (two-line row with a preview) styles. Fresh installs default to List; installs upgraded from an older version keep Text so the sidebar looks the way it did before the upgrade. This is separate from the Pinned section's style.
- **Session info** — choose what shows at the right edge of each row: **Time** (default), **PR status** (a status icon plus a monospace `#number`; only the icon is colored — green open / gray draft / red closed / accent merged; the open green follows the row surface so it stays readable on both the rest background and the inverse selected pill; a small orange dot on the icon means the PR still has unresolved review threads; unknown state shows a gray icon; sessions without a PR show nothing), **Tokens** (compact total like `1.4M`), and **Cost** (`$`/`¥` by currency). Multi-select; items render in the order you selected them.

**Pinning:**

- Right-click a session and pick **Pin** to keep it at the top. There's no cap on the number of pinned sessions; a newly pinned session goes to the **front** of the pin order (most recent pin first).
- Right-click a pinned session and pick **Unpin** to remove the pin.
- Open a project's overflow menu and pick **Pin project** to move the whole project into **Pinned**. Project pins are independent from session pins, remain available after a restart or project rename, and can be expanded or collapsed inside **Pinned**.
- Pinned projects and sessions share one draggable order. Newly pinned items move to the front, while the other pinned items keep their relative order. Use **Unpin project** to return a project to its position under the current project sorting mode.
- The **Pinned** section keeps its own display style: **Text**, **List**, and **Card** — Card mode is exclusive to Pinned.

**Collapse / expand all groups:**

- The fold button next to the Organize button collapses or expands every group at once. The tooltip always names the next step.

**Searching:**

- The search box matches against the **session title only** — not message content and not the working directory path. If you can't remember a session's title, browse via project / agent filters instead.

**Right-click actions:**

- On a regular session: **Pin / Unpin**, **Rename**, **Move to project** (submenu), **Copy session link** (a `kwork://session/<id>` deep link), **Open in new window**, **Archive**, **Delete**.
- On an archived session: **Rename**, **Unarchive**, **Copy session link**, **Delete**.

**Removing or deleting a project:**

- **Remove from sidebar** hides the project without touching anything: its sessions stay available as projectless chats in the main list, pinned ones stay in **Pinned**, and no files are deleted.
- **Delete project** is the destructive one — it deletes the workspace **and its files on Kwork Server**, and can't be undone, so the confirm dialog makes you type the workspace name first.

**Session statuses:**

- Sessions are **active**, **archived**, or **deleted** — there are no other states. Archiving hides a session from the default view without removing it; delete is unrecoverable from the UI.

**Notes:**

- Click the sidebar collapse arrow to shrink it to an icon-only strip — that's purely visual, you don't lose any features.
- **Pin state, order, hidden projects, project filters, and identity-based collapse/selection state are isolated per Kwork account.** Pin and hidden-project changes sync across open windows for the same account. Display-only preferences (list style, grouping toggles, sorting, session info) remain local to each window, so they don't sync between, say, a dev window and the installed app.
