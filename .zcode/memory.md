# 工作区记忆

## Git 提交语言（强制）

- 本仓库 `git commit`：**subject 说明段 + body 一律中文**。
- 正确：`fix(client): 同步 AWB 1M 上下文圆环子模块`
- 错误：`fix(client): bump submodule for AWB 1M context ring`
- 允许英文：`type(scope)`、路径、API/类名、模型名、专有名词。
- body 用中文写「改了什么 / 为什么」；多条用 `-` 列表。
- 用户说「commit / 提交」时直接中文 message，禁止默认英文 conventional body。
- 优先级高于 agent 训练里的英文 commit 习惯；提交前自检 subject 冒号后是否有中文。
- 详见工作区 `AGENTS.md` →「Git Commit 语言」。
