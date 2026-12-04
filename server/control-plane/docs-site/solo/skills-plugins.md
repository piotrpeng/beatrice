# Skills 与插件

## Skills

Skill 是一份写好的「这类事该怎么做」：一段说明加上可选的脚本和参考资料。AI 碰到对应的事会自动按 Skill 来，你也可以在输入框里用 `/` 点名某个 Skill。

侧栏「插件」→ 「Skills」页签能看到你账号下装了哪些 Skill，点「添加 Skill」上传新的。

![Skills 页](/img/solo/skills.webp)

Skill 跟着你的账号存在服务器上，Claude Code 和 Codex 都能用。别人的 Skill 你看不到，你的别人也看不到。团队要共用的 Skill，放到团队空间里，见[团队 Skills](/team/skills)。

## 插件

插件给 AI 扩展新的工具和集成，比如接一个内部系统。在「插件」页签里能看到已装的插件，按 Claude Code / Codex 分别管理，点「添加插件」安装新的。

## 外部工具（MCP）

想让 AI 连你们自己的系统（数据库查询、工单系统、内部 API），可以接 MCP 服务器：**设置 → 工具 → 外部工具**，支持远程 HTTP / SSE 服务，或在本机运行的命令。也可以直接让 AI 帮你加：「帮我接一个 MCP，地址是……」。
