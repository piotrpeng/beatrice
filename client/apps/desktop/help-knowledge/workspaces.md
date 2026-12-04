---
id: workspaces
title: Workspaces — where your files live
summary: A session's working directory is a workspace on Kwork Server; create one by uploading a local folder, and attachments go into its uploads/ folder.
---
The agent runs on **Kwork Server**, so it can only see files that are in a **workspace** — a directory in your Server account. Your desktop's own drives are not visible to it.

**Creating a workspace:**

- In the left sidebar's **Projects** section, use **New project**: pick a folder on this computer and it is uploaded to Server as a new workspace, then a session opens on it. A progress toast shows the upload; if some files are skipped, the toast says how many.
- The workspace path looks like `awb://<name>` in the UI. Inside a session you just use ordinary relative paths — the agent's working directory is the workspace root.
- A workspace belongs to your account, so any machine you sign in from sees the same projects and files.

**Sessions without a project:**

- A plain chat (no project) binds to your **default** workspace. It still runs on Server, so anything it writes lands there.

**Adding files to an existing workspace:**

- Attach files in the composer (paste, drag, or the attachment button). They are **uploaded into that workspace's `uploads/` folder**, and the attachment path the agent sees is workspace-relative — so it can just read the file.
- For a large batch, ask the agent to move or reorganize the uploaded files once they're in the workspace.

**Getting files back out:**

- Ask the agent — it can read any file in the workspace and show you the contents. There is no automatic sync back to the folder you uploaded from; the local copy and the workspace copy are independent after upload.

**Notes:**

- SSH projects behave the same way from the agent's side: the agent runs in a Server-side scratch workspace and reaches the remote machine over SSH (see the Remote topic).
- Because the files are on Server, git operations the agent runs happen on the Server copy, not on your local checkout.
