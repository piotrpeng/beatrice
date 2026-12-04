---
id: remote
title: SSH hosts and SSH projects
summary: Register SSH hosts in Settings > Remote, then open a project on one — the agent still runs on Kwork Server and reaches the host over SSH.
tab: remote-control
---
<!-- Modified by the Kwork project. -->
Settings > **Remote** manages the SSH hosts your agent can operate.

**Adding a host:**

- Add a host with the **+** button: alias, hostname (IP or domain), user, port (default 22), and an auth method (private key or password).
- Hosts are stored in **your Kwork Server account's** `~/.ssh` — not on this desktop. They follow your account to any machine you sign in from.
- A host's status dot turns green once it connects.

**SSH projects:**

- Once a host connects, you can open a **project** on it: pick a directory on that host and a session opens with it as the working directory.
- Important: the agent itself still runs **on Kwork Server**, in a scratch workspace Server creates for that project — it is not a Claude process on the SSH host. It reaches the host through SSH tools (run commands, read and write files there).
- That means an SSH project consumes the same subscription and shows up in the same usage figures as any other session. File attachments you upload land in the Server-side scratch workspace, not on the SSH host.

**Notes:**

- The agent's SSH tools reuse these **same** registered hosts — if a tool reports the host isn't found, add it here first.
- Scheduled tasks do not support SSH projects; a scheduled task must target a Kwork Server workspace.
- This is not remote control of your desktop — there is no device-pairing feature in this build.
