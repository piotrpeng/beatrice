---
id: models-and-compat
title: Choosing a model
summary: Pick a session's model from the composer dropdown; the list comes from the Kwork Server catalog and there is nothing to configure.
tab: providers
---
<!-- Modified by the Kwork project. -->
You pick the model a session uses from the **model dropdown in the composer toolbar**. The list comes from the **Kwork Server catalog** — the same models shown in Settings > Model Providers.

**Switching mid-session:**

- Open the dropdown and pick a different model. It takes effect on the **next turn**; the choice is remembered for that session.

**Non-Anthropic models:**

- If the catalog offers non-Anthropic models, you can select them directly — there is no compatibility toggle to flip. Server handles the request differences.

**Notes:**

- The dropdown has no "add a model" or "connect a provider" entry: the catalog is decided on the Server side, not per machine (see the Providers topic).
- The model list follows the session's **engine** — Claude Code and Codex have separate catalogs, both decided on the Server side.
- Model choice affects what you spend; see the Usage topic.
