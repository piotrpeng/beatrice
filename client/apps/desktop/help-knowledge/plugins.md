---
id: plugins
title: Plugins (extending what the agent can do)
summary: Install Claude native plugins into your Kwork Server account from the Plugins page; they add tools and slash commands to every session.
tab: ghosts
---
<!-- Modified by the Kwork project. -->
Plugins extend what the agent can do — they add AI-callable tools and slash commands. Kwork uses **Claude's native plugin format**; a plugin is a folder (or a packaged archive of one) containing commands, skills, agents, and MCP definitions.

**Where they live:**

- Plugins are installed into **your Kwork Server account's home directory**, not onto this desktop. They follow your account, so any machine you sign in from sees the same plugin list.
- Because the agent runs on Server, an installed plugin is available to every session immediately — there's nothing to install per project.

**The Plugins page:**

- Open it from the **Plugins** entry in the left sidebar.
- The page lists your installed plugins with their description and version. Click one for its detail view, which lists the slash commands it contributes.
- Search the list by name or description.

**Installing, enabling, uninstalling:**

- **Install** with the import button — pick a plugin **folder** or a packaged plugin **file** from this desktop; it is uploaded and unpacked into your Server account.
- **Enable / disable** a plugin from its row or detail page. Disabling keeps it installed but stops the agent from seeing its tools and commands.
- **Uninstall** removes the plugin from your Server account.

**Using a plugin:**

- The plugin's slash commands show up in the composer's `/` palette (see the Commands topic).
- You don't have to invoke a command explicitly — the agent can also pick an enabled plugin's tools on its own when a task calls for it.

**Notes:**

- Enabling or disabling takes effect on the **next** agent query, not retroactively in the current turn.
- Skills (`/` slash commands) and plugins are managed on the same surface — see the Skills topic for skills.
