# AWB 产品模式：原版功能隐藏清单

**AWB 产品模式（`isAwbProductModeEnabled()`，默认 ON）下，下列原版 Cindy 功能对用户不可见。** 再藏、再露出、或把某项改造成 AWB 可用时，必须同步改本清单，不要只改代码不改这里。

判定原则：本机 / Cindy 云专属、对 AWB Server 会话无效或误导的入口，藏；能接到 Server 工作区且用户会用的，留或改造。

**引擎不是判据，数据源才是。** Codex 已作为引擎接入（ADR-0012），不再有 vendor 级整体屏蔽。上表里剩下的 Codex 条目全是**本机专有能力级**屏蔽——藏的理由是那个入口的数据源只可能在用户桌面（本机 rollout 文件、本机 OAuth token、本机 codex CLI），AWB 下没有对应物，不是「Codex 不配有」。

## 设置页

| 位置 | 隐藏内容 | 门禁 |
|---|---|---|
| 设置 tab | IM 机器人 | `awbHiddenSettingsTabs` 含 `im-bot` |
| 设置 tab | 语音输入 | `awbHiddenSettingsTabs` 含 `voice-input` |
| 设置 tab | 用量和计费（云计费面） | `awbHiddenSettingsTabs` 含 `billing`；`?tab=billing` 落到「用量历史」。「用量历史」反过来只在产品模式露出，数据源是 Server `operator_usage` |
| 通用 | Agent 资源占用（本机并发/优先级/限核） | `SettingsView` 不渲染 `AgentResourceSection` |
| 通用 | Git 安全保存点 | `SettingsView` 不渲染 `GitSafetySection` |
| 通用 | 实验性功能（含 LSP Beta） | `SettingsView` 不渲染 `ExperimentalSection` |
| 通用 · 应用行为 | 「保持电脑唤醒」（本机 `powerSaveBlocker`） | keepAwake 的读写通道住在 device-link，产品模式编译 flavor 不装载其 runtime 与 IPC（preload 的 `disabledDeviceLink` 会抛错）——留着的开关拨下去必定弹回。`WindowBehaviorSection` 产品模式不渲染该行 |
| 通用 | 语言下拉的日文 / 韩文 | `LanguageSection` 吃 `awbHiddenLocales()`（`ja` / `ko`）；已选这两项时回退「跟随系统」 |
| 个性化 | 智能通讯录整节 | `SettingsView` 不渲染 `ContactsSection` |
| 个性化 | 默认终端 shell | `SettingsView` 不渲染 `TerminalShellSection` |
| 关于 | 使用统计（TapDB 埋点开关） | `AboutSection` 产品模式不渲染 `AnalyticsToggleRow`。埋点打的是上游 Cindy 的 TapDB 项目，我们看不到数据；且采集要求「已同意《隐私政策》」，而 AWB 用户走 local 会话、同意窗口在登录时就被封死 —— 这个开关拨到底也发不出一个字节 |
| 关于 | Cindy 服务条款、隐私协议与社交渠道 | `AboutSection` 产品模式不渲染法律和社交入口 |
| 远程控制 | 「我的设备」（device-link） | AWB 编译 flavor 不装载 device-link runtime 与 IPC |
| 远程控制 · SSH | 读本机 `~/.ssh` 的 RemoteSection | `isAwbProductModeEnabled()` 时 `RemoteControlSection` 渲染 `AwbRemoteHostsSection`（读写 Server 当前 operator 的 `$HOME/.ssh`），不读本机桌面 `~/.ssh` |
| 连接 · 内置工具 | 飞书机器人 / Personal WeChat / Slack | `builtin-plugins.ts` 的 `AWB_HIDDEN_PLUGIN_IDS`：产品模式下这三个既不进 registry（工具列表里没有），也不进 `BUILTIN_LIZI_MCP_IDS`（MCP provider 根本不构造） |
| 设置搜索 | 上表产品模式不渲染的分区（Agent 资源、Git 安全点、实验功能、保持唤醒、通讯录、终端 Shell、我的设备、读本机 `~/.ssh` 的 SSH）与「添加供应商」 | 各分区旁 `*.settings-search.ts` 的条目用 `isVisible: () => !isAwbProductModeEnabled()` 剔除；藏新分区时同步给它的搜索条目加这条门禁，否则能搜到、跳过去是空的 |

## 其它入口

| 位置 | 隐藏内容 | 门禁 |
|---|---|---|
| 左上角 ≡ 菜单 | 资源用量独立窗口 | `MenuButton` 不渲染该项 |
| 侧栏资料卡 | 下载手机版 | `UserInfoSection` `mobileDownloadEntry = null` |
| 被控横幅 | 「正在被某设备控制」 | AWB 编译 flavor 不装载 device-link runtime 与 IPC |
| 自动化任务表单 | 飞书 / 企微通知 | `ScheduleFormDialog` 产品模式不渲染这两项（无 Cindy IM 通道） |
| 自动化任务 · 脚本模式 | 可调用能力（Jira / 飞书 / 派发）+ Cindy 协议说明 | `ScheduleFormDialog` 不渲染选择器；`buildScriptConfig` 强制 `capabilities=[]` |
| 自动化任务 · 项目下拉 | 「选择其他项目文件夹」本机浏览/上传 | `ScheduleChips.ProjectChip` 产品模式传 `hideLocalWorkspaceActions`；新建工作区走侧栏上传 |
| 模型下拉 | 「添加模型 / 连接来源」跳本机供应商页 | `ModelSelector` 在产品模式下丢掉 `onNavigateToProviders` |
| 模型下拉 | 来源断开时的「重新连接来源」 | `ChatInput` 对 AWB / SSH 会话不传 `onReconnectSource`；模型来自 Server，没有本机来源可重连 |
| 新建 / 添加远程 | device-link 对端设备目标 | AWB 编译 flavor 不装载 device-link runtime；本机空目录项目被 `requireRemoteWorkspace` 拦截 |
| 新建对话首屏 / 会话顶部 | 「连接供应商」引导卡与引导条 | `useProviderOnboarding` 的 `visible` 判定含 `isAwbProductModeEnabled()`；模型来自 Server catalog，本机供应商目录恒为零连接，不加门禁则每个新用户首屏必现 |
| 右栏「后台任务」页 | 子 Agent 条目（Claude / Codex） | `BackgroundTasksBody` 把 `listSessionTasks` 结果里 `kind === 'agent'` 的条目滤掉；子 Agent 只在「子代理」页看，聊天里的子 Agent 卡也跳那里，后台任务页只留 Workflow 和后台命令 |
| 会话输入框 | 麦克风 / 语音输入按钮 | `ChatInput` 已去掉语音 UI（设置 tab 也藏了） |
| 侧栏会话菜单 | 「导出会话」.cshare | `SessionItem.canExportShare` 要求 `!remoteHostId`，AWB 行自动没这项 |
| 侧栏项目右键 | 「同步此项目的 Codex 任务」 | 读的是桌面本机 rollout 文件，AWB 下 codex 跑在 Server，本机没有对应数据源；`ProjectNode` 产品模式不渲染该菜单项 |
| 会话报错卡 | Codex 401 的「去跑 `codex login`」引导 | AWB 凭证在 Server 侧，桌面不持票，用户没有可执行的修复动作；`ErrorBanner` 对 AWB 会话走单独分支，只说明状态 |
| 会话报错卡 | Codex 401 的「同步登录态」按钮 | 该动作是把本机 auth.json 推到远端机器，与平台共享凭证模型冲突（ADR-0012）；对 AWB 会话屏蔽 |
| 用量展示 | 本机 codex 限流直连 `chatgpt.com/backend-api/wham/usage` | 要本机 OAuth token。余量本身要显示，但走节点 RPC `codex_subscription_usage` 代查 |
| 设置 · 账号 | 桌面侧 codex 凭证对账（auth-link / 失效标记 / 账号指纹 / OAuth 就绪度） | 建立在「桌面装了系统级 codex CLI」这个前提上，AWB 下没有对账对象 |
| 插件页 | Ghost / .cindy 插件市场 | `router` 换成 `AwbClaudePluginPage` |
| Skillhub 市场 | xd 组织内部市场 | `canAccessSkillhubMarket` 只认 xd org；AWB 身份是 personal |
| 登录页 | Cindy 云账号/社交/SSO | `renderAwbLogin()` 短路（代码保留，用户看不到） |
| 产品身份提示词 | 「开源 AI 助手」与 `makecindy/cindy` 源码地址 | `resolveHostIdentityPrompt()` 产品模式只留 `You are Kwork.` |

## Kwork 自己暂时藏起来的功能

不是原版 Cindy 的功能，记在这里只为一处查全；藏了什么、留了什么、怎么恢复写在各自的 ADR 里。

| 功能 | 藏掉的入口 | 记录 |
|---|---|---|
| 团队项目的 SVN 仓库 | 添加资源对话框的「SVN 仓库」页签、任务详情侧栏及其自定义菜单的「SVN 提交」、员工 `project_resource_add` 的 `kind: svn`、能力清单和用户文档 | [ADR-0039](../adr/0039-团队项目支持SVN仓库.md) 状态一节 |

## 整体移除，不是产品模式屏蔽

下面这项不在上面的表里，因为它不受 `isAwbProductModeEnabled()` 控制 —— 是从 fork 里整个拿掉的，产品模式关掉也不会回来。单列在这里，免得下一个人把它当成漏掉的适配去补。

| 项 | 移除到什么程度 | 提交 |
|---|---|---|
| **会话菜单「移动到项目」** | 侧栏普通行、置顶卡片、会话顶部菜单三处入口全部移除；会话移动不会完整切换运行中的 agent 工作区，底层能力保留但用户不可触发 | 本次提交 |
| **Pi 引擎** | `main/maker-host/pi-host.ts` 及其 6 个测试整文件删除；从二进制下载、Maker 注册、引擎选择器（`SELECTABLE_VENDORS` 只剩 `['cc','codex']`）三处摘掉 | `4b1ba2e63` |

留在仓里的 Pi 痕迹是**有意不清的**：`packages/maker-core/src/agents/pi/` 整目录还在（删了会让上游追平每次都打架），`packages/model-providers` 里上游新增的 Pi 目录跟着上游走。这些代码在本仓够不到 —— 没有 host、选择器里也没有入口。

所以：

- 看到公共层的类型写成 `'claude-code' | 'codex'` 二选一而不含 `'pi'`，**那是对的**，不要"顺手补齐"
- 例外是**校验器**：拒绝 `'pi'` 会让整个 payload 抛错而不是丢一项，那是真 bug（`useAgentCapabilities` 的 `isOptionalNewSessionDefault` 踩过）。类型收窄可以，校验时遇到 `'pi'` 要能安全忽略
- 真要把 Pi 接回来，那是一次与 Codex 接入同等规模的工作，先写 ADR

## 改这类东西时

1. 藏新入口 → 在上表加一行（位置 / 隐藏内容 / 门禁文件）
2. 某项改造成 AWB 可用并重新露出 → **删掉该行**，不要标「已恢复」
3. 只改实现、用户仍看不见 → 清单不动

上表是「现在藏了什么」的唯一事实源。

## 还没做的改造（不急，动前先给方案）

1. `/plugins` 与 `/skillhub` 合并为统一远程能力管理；skillhub 市场可见性从「xd org」改为「AWB 已配置」
2. Scheduler 执行结果回推 / 通知闭环，以及调度成本展示
3. 用量从设置 tab 提升为侧栏 / 顶栏独立入口

登录页云账号状态机不处理：`renderAwbLogin()` 已经短路，代码保留、用户看不见。

产品模式（Solo 和 Team）不启动灵动岛（Agent Island）服务，不显示其悬浮窗菜单、设置页或设置搜索入口。
