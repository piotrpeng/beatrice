<!-- Modified by the Kwork project. -->
# UI 模拟数据：免登录看真实界面

> **读取时机**：要在 Desktop 上检查界面、截图、做 UI 回归，又不想登录真实账号或碰真实数据时；
> 新增或修改模拟任务、`--mock` 启动参数时。

开发版加 `--mock` 启动后直接进入主界面，不登录、不连 Kwork Server，也不碰正式或日常 dev
数据。库里预置两个演示项目、十来个不同状态的任务和它们的消息，适合检查任务列表、任务页、
消息渲染、深浅色和多语言这类只关心界面的改动。

模拟任务是本机项目任务（工作目录在沙箱的 `ui-mock/projects/` 下），不是 AWB / `ssh://` 会话：
只用来看渲染，不要在里面发送；登录、发送、AWB 会话、真实 Agent 运行仍要用真实账号在
`Kwork-dev` 上验证。

```bash
bun run restart:desktop:remote --region=global --mock --isolated=ui-mock
bun run restart:desktop:remote --region=global --mock --isolated=ui-mock-<名字>   # 另开一份，可与别的 worktree 并行
```

## 数据正本

`packages/maker-shared/src/uiMock.ts`（`@cindy/maker-shared/ui-mock`）：

- `UI_MOCK_PROJECTS`：演示项目 `kwork-demo`、`design-system` 及几个小文件。
- `UI_MOCK_TASKS`：置顶、超长标题、英文、无文件夹对话、自动化、已归档等任务；
  `登录页窄窗口错位排查` 一条覆盖标题、表格、代码块、列表、引用、思考与工具调用。
- `buildUiMockRows()`：按 Desktop 数据库行的格式生成任务与消息。

要加一种界面状态，就在 `UI_MOCK_TASKS` 里加一条任务。只用 Desktop 已有的消息格式（`user`、
`assistant`、`thinking`、工具调用与结果），不要为模拟数据新增数据库字段或协议。

## 写入规则

- 新沙箱首次启动直接进入免账号的「未登录」模式（相当于点过一次「跳过登录」）；之后在沙箱里
  自己登录或切换模式，以你的选择为准。
- 每次本地数据库就绪时补齐缺失的模拟任务；已存在的任务不覆盖，测试中改名、归档、删消息等改动
  会保留，删掉的模拟任务下次启动重新出现。
- 想回到初始状态：退出这个实例后删除沙箱目录（启动日志里 `Isolated dev user data` 一行给出的
  路径），再启动一次。
- 同时满足才会写入：源码运行（非安装包）、`--mock`、隔离沙箱且不是日常 `dev` 沙箱、免账号的
  本地数据所有者。启动器对裸 `--mock`、`--isolated`、`--isolated=dev`、`--preserve-running`
  直接拒绝；安装包或其它 profile 里即使环境变量 `XDT_UI_MOCK` 残留也会被主进程清掉。实现见
  `scripts/restart-desktop-remote.mjs`（`uiMockArgvConflictMessage`）、
  `apps/desktop/src/main/index.ts`、`localDb/uiMockSeed.ts`。
- 单个组件的改动优先用 `bun run ui:check`；`--mock` 用于需要完整主界面、真实路由和侧栏交互的检查。

## 边界

- 模拟数据只用于开发与界面验收，不进安装包逻辑，不上传，不触发真实 Agent。
- 不在模拟数据里放真实姓名、邮箱、路径或聊天内容。
- 截图来自模拟数据时要写明，不能当作真实账号、真实 Agent 行为已验证的证据。
