---
id: providers
title: Where models come from
summary: Models are served by Kwork Server — Settings > Model Providers is a read-only catalog; there is no key to paste and nothing to connect.
tab: providers
---
<!-- Modified by the Kwork project. -->
Kwork does not use per-machine model providers. Every session's model is served by **Kwork Server** using the shared subscription tied to your account.

**Settings > Model Providers:**

- The page is a **read-only catalog** of what Server currently offers: model name, mode (chat / edit), and context window.
- **Refresh** re-fetches the catalog from Server.
- There is nothing to connect and no API key to paste. You don't need an Anthropic account of your own.

**Notes:**

- If the list is empty, you are signed out or Server is unreachable — check your sign-in first.
- Which models appear is decided on the Server side; a model showing up here is what makes it selectable in the composer's model dropdown (see the Choosing a model topic).
- What you spend on these models is shown in **Settings > Usage & billing** (see the Usage topic).
