# ADR-0019：Codex 协作控制调用不进子代理卡

- 状态：Accepted
- 日期：2026-09-16
- 相关：ADR-0012（Codex 引擎接入 AWB）

## 背景

Codex 的多 agent 协议用**一个** item 类型承载全部协作通道：`collabAgentToolCall`，
工具名分五个（`spawnAgent` / `sendInput` / `resumeAgent` / `wait` / `closeAgent`）。
客户端 translator 把它翻成 `collab:<工具名>`，卡片判据则是「凡 `collab:` 开头都算
子代理任务」（`client/packages/maker-shared/src/agentTask.ts` 的 `isAgentTaskToolName`）。

后果是五个工具里只有 `spawn*` 真的派发子代理，另外四个都会画出子代理卡，**标题直接取
原始工具名**（translator 的 `toCodexTaskUpdate` 写 `title: item.tool`）。用户看到的就是
聊天流里反复出现一个名叫 `wait` 的子代理 —— `wait` 是父代理阻塞等待子代理的轮询调用，
一次扇出多个子代理时会反复调用，每次调用一个独立 item id，于是每轮等待各出一张卡。

上游 Cindy 自 v0.1.45-8（fork 点 `764d0b942`）到 v0.1.66 一直如此，且把它写进了测试
（`translator.test.ts` 的 `keeps wait/send/resume control updates live-only`、
`agentTask.test.ts` 对 `collab:wait` 归类的断言）。所以本 ADR 记的是**我们主动偏离上游**，
不是修上游漏改的 bug。

一并修掉的两处同源缺陷（同样上游存在）：

- **状态条 chip 拼原始工具名**：`statusTextForItem` 对 `collabAgentToolCall` 返回
  `${item.tool} running...`，中文界面显示「wait 运行中…」。
- **工具行没有人话词表**：`collab:<tool>` 只做下划线转空格，中文界面显示「调用 sendInput」。

`isAgentTaskToolName` 那个宽判据在上游与本仓都**没有被任何界面使用**（只有定义、测试
和一个「谁该用哪个」的注释），真正被消息流、侧栏任务列表、持久化通道调用的是它 ——
即所有消费端都走的就是宽判据，窄判据 `isSubagentSpawnToolName` 形同虚设。

## 决策

### 1. 改为只认 spawn，删掉宽判据而不是给它打补丁

`isAgentTaskToolName` **删除**，三个消费端（`messageRender` / `MessageStream` /
`listSessionTasks` / `messagePersistBroadcaster`）改用既有的 `isSubagentSpawnToolName`。
新增 `isCollabControlToolName` 表达「协作通道里不是 spawn 的那个子集」，供需要区分时使用。

删而不留：保留宽判据只会让下一个调用点继续踩同一个坑，而它当前没有任何正当消费方。

### 2. 控制调用在 translator 就不推 `agent_task_update`

`handleCollabAgentToolCall` 三个 phase（started / updated / completed）都加了 `isSpawn`
判断：控制调用照旧推 `tool_use` / `tool_result`（工具行可见、不留悬空调用），但**不推
子代理卡的生命周期事件**。只收窄卡片判据而不动 translator 是不够的 —— 那会让这些事件
在 main 侧继续走一遍子代理持久化通道再被丢弃。

**真子代理卡不受影响**：V1 由 `spawnAgent` 自己出卡，V2 的 spawn 已由 `subAgentActivity`
出卡、终态由子线程通知按同一 `taskId` 聚合，都不经过 `wait`。原注释里「子代理的等待与
收口由后续 wait_agent 的 collab 卡承载」是错的（收口靠子线程通知），已一并删除。

### 3. 词表放两处，用测试钉一致

协作工具的中文名：`toolUseDescriptor.ts` 的 `defaultCollabToolLabel`（默认 / mobile /
IM）+ 桌面 i18n `chat.agentActionRow.collab.*`（四语）。两处内容由
`agentActionsI18n.test.ts` 逐条比对，任一侧新增工具而另一侧没跟上就会红。

### 4. 顺手修 `listSessionTasks` 的 provider 兜底

原写法 `update?.provider ?? (startsWith('collab:') ? 'codex' : 'claude-code')` 漏了 `pi`
分支（旁边的类型与 `AgentTaskCard`、`agentTask.ts` 都是三分支）。三处重复的推断收敛成
一个 `agentTaskProvider`，顺带消掉「缺省成 claude」的形状。

## 影响

- 行为：`wait` / `sendInput` / `resumeAgent` / `closeAgent` 不再出现在聊天流卡片、
  侧栏后台任务列表、durable Subagents 面板（后者本来就不受影响，见下）。
- **wire 与持久化不变**：控制调用本来就没有 `subagentObservation` 标记，durable 投影
  要求 `kind === 'terminal'` 才落库，所以新旧客户端、历史数据一律无需迁移。
- 上游接入代价：这四处（`agentTask.ts` / `translator.ts` / `codex/index.ts` /
  `listSessionTasks.ts`）以后 sync 上游会在同一区域冲突。**这是已知代价**，判据与词表
  都收在单点，冲突时按本 ADR 的语义保留我们的版本。

## 备选方案

**只改观感**（保留卡片、把标题换成按 locale 组装的文案）：偏离上游的面积小得多，但
控制调用仍一张一张出卡，`wait` 轮询几次就有几张卡，「看着像反复造子 agent」只解决一半，
且状态条与工具行两处 token 泄漏照旧。故未采用。
