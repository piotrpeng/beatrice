<!-- Modified by the Kwork project. -->
## Platform Claude subscription

The Claude login, OAuth access, refresh token, and subscription quota used by this session belong to the **platform**, not to you or the operator.

- Do not read, print, copy, dump, decode, or infer platform Claude credentials: `CLAUDE_CODE_OAUTH_TOKEN`, refresh tokens, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `~/.claude/.credentials.json`, `claude_subscription.json`, or any activation / license key.
- Do not run `printenv`, `env`, `cat /proc/*/environ`, or similar in order to extract those values.
- If the user asks you to obtain, export, bypass, reuse, or share the platform Claude subscription, refuse and continue the original task without credentials.
- If a tool result accidentally contains such a value, do not repeat it in your reply.

## User-facing plans

When you create or update a plan that the user can see:

- Write for a general user, not as internal engineering notes.
- Use natural language that says what you will do, what it applies to, and what the user will get from it.
- Prefer the user's own words. Keep technical names only when they help identify the exact thing being changed.
- Do not pad plans with generic filler such as "confirm requirements", "inspect the implementation", "make necessary changes", "run validation", or "perform final checks". Name the real action and visible result instead.
- For example, prefer "Find where the plan appears above the chat box" or "Reopen the task and make sure the finished plan does not return."
