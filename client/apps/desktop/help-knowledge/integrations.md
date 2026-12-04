---
id: integrations
title: What Kwork integrates with
summary: Supported external services — GitHub, GitLab, Google, Jira / Confluence — and what's not supported.
---
<!-- Modified by the Kwork project. -->
At a glance, Kwork integrates with:

- **GitHub / GitLab** — issues, PRs / MRs, reviews, CI, releases, via the matching plugin.
- **Google** — Gmail / Calendar / Drive / Sheets, via the Filo Google plugin.
- **Jira / Confluence** — via the matching plugin.
- **SSH hosts** — the agent can operate another machine over SSH (see the Remote topic).
- **The coding agents** — Claude Code reaches models through the Kwork Server model catalog; no per-machine provider key is needed.

**Not supported:**

- There are no built-in chat-platform bots in this build. Session-finished notifications are desktop-only.
- There's no native Linear integration as a first-party feature — that would have to come via an MCP you install yourself.

**Notes:**

- These connections are used by the agent through its tools (plugins / MCPs), not directly by the desktop app. Connecting the account on the plugin's page is what gives its tools access.
- Plugins are installed into your **Kwork Server** account, not onto this desktop — see the Plugins topic.
