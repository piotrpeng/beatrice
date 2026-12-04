# Cindy 上游接入手册

> 桌面代码 `client/` 是 [makecindy/cindy](https://github.com/makecindy/cindy) 的桌面 fork（不含 Android / iOS）。本文说明：**每次要把 Cindy 新版本的功能挑进 Kwork 时，怎么做**。

## 当前基线（2026-11-25 记录）

| 项 | 值 |
|---|---|
| 上游仓库 | [github.com/makecindy/cindy](https://github.com/makecindy/cindy) |
| 对齐的官方 tag | **[v0.1.144](https://github.com/makecindy/cindy/releases/tag/v0.1.144)**（2026-11-23） |
| fork 点（上游 `main`） | `764d0b942`（2026-08-12，即 `v0.1.45-8`） |
| 本轮上游终点 | `e506614b25`（2026-11-24，`v0.1.144` 之后） |
| 已接入进度 | 按 `d42f6f8ce3..e506614b25` 接入 11 月 24 日批准的 A、B 档 24 项、C 档 29 项（31 个 PR），以及 Solo 收件箱。11 月 25 日按同一固定上游补接 25 个产品 PR 和 1 个开发维护 PR。同日接入文件浏览器 #11392 及 Windows 修正 #11694。逐条见 [11 月 24 日清单](../plans/Cindy上游接入清单-2026-11-24.md) |
| 桌面目录 | `client/`（本仓直接存放，非 submodule） |
| 本地 remote | `upstream`，已 unshallow（`git rev-parse --is-shallow-repository` 必须是 `false`） |

> 接入通过独立复核和适用验收后，按第 8 步更新当前基线、README 和接入历史。

### 接入历史

11 月 24–25 日 A+B+C 共 82 个 PR 的接入一致性复核见[逐项对账](../plans/Cindy接入一致性复核-2026-11-25.md)。


| 日期 | 接入内容 | 上游基线 | 合入分支 |
|---|---|---|---|
| 2026-11-25 | 会话侧栏的目录列表、缩略图、原位 HTML／视频预览和系统预览。独立复核、235 项定向单测和 227 的 D-124 通过。 [文件浏览器对账](../plans/Cindy上游接入清单-2026-11-24.md#文件浏览器接入结果) | `860730946a`、`6f93710172` | `main` |
| 2026-11-25 | 补接 25 个产品 PR 和 1 个开发维护 PR。覆盖 AWB／SSH 会话恢复、账号隔离、节点网关、自动化、Solo 收件箱、Orca 和桌面体验。独立复核和落点门禁通过。 [逐条记录](../plans/Cindy上游接入清单-2026-11-24.md#2026-11-25-补接) | `e506614b25` | `main` |
| 2026-11-24 | C 档获批 29 项（31 个 PR）与 Solo 收件箱同批合入 `cb034ce7c8`。覆盖目标续跑、自动化恢复、审批、预览、MCP 附件及协同。227 的 D-2299 通过，核验范围见 [11 月 24 日清单](../plans/Cindy上游接入清单-2026-11-24.md#c-档接入结果)。 | `e506614b25`（`v0.1.144` 之后）与 Solo 收件箱 `043ea939e0` | `main` |
| 2026-11-24 | A 档 13 项、B 档 11 项。聊天、浏览器、MCP App、跨引擎交接、Orca、自动化和 Claude 额度。执行代码经独立复核，Server 相关模块 65 项通过。桌面全量单测与类型检查的已知失败及 D-2295 基线对照见 [11 月 24 日清单](../plans/Cindy上游接入清单-2026-11-24.md)。 | `e506614b25`（`v0.1.144` 之后） | `main` |
| 2026-11-19 | C 档追加 8 项，涉及 10 个 PR。Solo 默认项目、队列气泡、合并后归档、闲置归档、项目资料、聊天设置链接、前台输入让行和升级低速续传。功能提交 `d0a24314fe`。0118 迁移先经 `ac5037b0fe` 同步到主线。本批核验和下一批候选见 [11 月 18 日清单](../plans/Cindy上游接入清单-2026-11-18.md)。 | `d42f6f8ce3`（`v0.1.140` 之后） | `main` |
| 2026-11-19 | C 档获批 13 项。功能提交 `b0cae6aa1d` 通过独立复核，Windows D-115、D-118、D-2281 以及 lab R-02（双引擎）、S-03、W-1157 通过。接入口径、迁移与验证范围见 [11 月 18 日清单](../plans/Cindy上游接入清单-2026-11-18.md)。 | `d42f6f8ce3`（`v0.1.140` 之后） | `main` |
| 2026-11-18 | 单条接入 `c7c64e99e0`（#4062）的内网导航行为：内置和外置浏览器都支持直连内网网站，显式代理沿用 HTTPS 公网域名名单。 | `9e244c9ad3` | `main` |
| 2026-11-18 | A、B 两档。包括双引擎续跑与生成速率、Codex 原生压缩、异步提问、Solo 自动化收尾、Orca 回报和队列、浏览器与 MCP App、长会话和文件预览。AWB/SSH 链接保存用例 F-16、S-09。 | `d42f6f8ce3`（`v0.1.140` 之后） | `main` |
| 2026-11-06 | `9e244c9ad..4f9027921d` 一轮 A+B+C **梭哈**（用户拍板「一次性全接」）：908 个 PR 单元里 800 个碰桌面，分档 A 75 / B 70 / C 66 / 已包含 20 / D 569；实际落地 **152 条**，59 条因缺前置或结构分叉没接（清单 `docs/plans/Cindy上游接入清单-2026-11-06.md`）。4 条并行线各在一个 worktree 解冲突后整合。过程要点：① 分档后又补了一轮「上游修的缺陷本仓是否真有」核对，153 条 A/B 里 96 条确有、49 条需按本仓改写、5 条本仓无此路径转 D、3 条已包含；② 上游提交带进来的 24 个 CRLF 文件归一 LF（否则合并整文件报冲突）；③ 合并遗留的「只搬调用没搬定义」逐处补回：`hasCompleteUsageSnapshot`、`dCacheCreate1h`、`requestToleratingArchivedThread`、`isTerminalTurnEvent`、`AgentEvent.hostProjection`、`isToolResultFailureLike`、`ScheduleMutationGuard`/`assertScheduleMutationGuard`；④ 测试与源码版本差按新行为对齐（agent-input-coordinator 342、sessionsStore 26、maker-shared 1298、maker-scheduler 261、maker-core 仅剩基线 3 条环境相关失败）；⑤ `ScheduleFormDialog` 的上游页签式重写没接（合并后 JSX 结构不闭合，回退本仓版本）。验证口径当时只有落点闸门、单包 typecheck 和相关单测，漏掉了 desktop 全量 typecheck，合入后又补了一轮修复（见第 6 步与已知的坑 23、24）。 | `4f9027921d`（main，`v0.1.121` 之后） | `main` |
| 2026-10-30 | 协作补齐冷恢复串行取消、持续任务授权、账号选择恢复、回报身份、图片插话、Lead缓存、身份差量、队列失败保留与Worker错误/待确认通知；接入interrupt/merge/update/status/history及带expected_generation的运行配置工具。新增D-1942～D-1951；当前边界和验证见[协作现状](协作模式现状.md)。 | `59fdd45394`（定向协作） | `main` |
| 2026-10-30 | Orca 九组定向对账：交付凭证、稳定计划执行快照、回报归属、错误/等待投影、完整创建选择、目标准入与同仓库源分支、FIFO 提示、诊断脱敏。AWB/SSH × Claude/Codex 保留 Server 适配；凭证增加权限/计划往返代次失效。新增 D-1930～D-1935，完整差异与验证边界见 [核查报告](协作模式现状.md)。 | `59fdd45394`（定向取协作逻辑） | `main` |
| 2026-10-30 | 单条直取 `a0eac6cbea`（#6103）：订阅生图从 Responses 宿主模型改走 Codex 独立的 `images/generations` / `images/edits`，修部分账号 400。按终态手工映射到 `kwork-brain`，不 cherry-pick：多账号 `providerId`、`imageProtocol` 和上游媒体文档本仓没有，一律剔除；前置 `a1f677a49`、`b8ab1d51c` 不接。这个适配器在产品模式下只有 Ghost 插件的 `GhostCindySlot` 会调，AWB 会话走不到，接入是为了让节点侧 `awb_node/image_tool.py` 与上游同一份协议（用户拍板） | `9e244c9ad`（main，`v0.1.115` 之后） | `main` |
| 2026-10-24 | 第二轮：`v0.1.108-beta..9e244c9ad` 的 C 档「全接」（用户拍板，10 条线并行）。MCP Apps：标准 `ui://` 交互卡片（#6057 及 iframe 销毁、加载图标两条），AWB 下只对经隧道回桌面的 stdio 自定义 MCP 出卡片；远程 http / sse 自定义 MCP 保持由 Server 上的引擎直连（线上行为不变，只在 Server 能访问的地址照常可用），不出卡片。富组件回答（前置 `1185ad030`）：两个引擎的系统提示词经 `answerDeliveryPrompt` 带「回答呈现协议」（Claude 进 `systemPrompt.append`、Codex 进 `developerInstructions`），围栏名沿用 `cindy-ui`，面向用户文字改 Kwork，与 Artifact / visualize 并存；按钮 / 表单可把一句话发回当前对话。每个会话系统提示词约多 8 KB。浏览器与电脑操作：`afterSnapshot`、配方 guard / expect 与试跑、opencli 配方全量刷新（新包 `packages/opencli-vendor`，审批名改 `kwork_browser`）、电脑操作 observe 与 CUA 0.37；前置 `3f4ec18ec` 只取读门与 frames。配方逐次审批只在 Codex 生效（Claude 的 browser MCP 在 cc-mgr 免审批名单里）；第三方声明只手工补了 OpenCLI，发版前要在 Windows `bun run licenses:generate`。配色与外观：墨水 + 透明度中性色（前置 `b82a159c51`）、登录页灰阶（保留本仓登录页背景）、设置独立「外观」栏目（终端字体并入）、壁纸加 20 张通用风景随包（不收 Cindy 立绘，Kwork 三张场景在前）与交叉淡入、侧栏间距。错误展示：统一 `ErrorNotice`（前置 `105544a72`，ErrorBanner 的 AWB 额度 / 401 / 错误码本地化行为保留）、自动化切模型 / Harness 失败本地化、错误卡「诊断」、终态错误只弹一次（#3593 `769360c364`）与已落库报错关闭后不再冒出。右栏与文件树：页签可单独弹成窗口（复用本仓完整 preload，避开 2026-08-29 回滚的坑），文件树虚拟滚动与位置恢复；聊天区四边页签组没接。链接与下载：取回可中止并带进度 / 取消、多下载合并成一条提示、链接 / 文件 chip / 会话链接统一快捷操作（会话链接新窗口定位到消息），危险文件仍只另存。侧栏与自动化：归档绑了自动化的任务先确认、被归档的绑定任务下次运行先恢复再跑（不再暂停自动化）、对话分组右键菜单、更新重启确认写清会打断什么、底栏状态卡基建、组词 Esc 不冒泡、文案 4 条。消息与 Codex：采样断线重试的半截回复标未完成（按 Codex 0.158.0 实际文本核对）、迟到全文按 `agentMessageId` 改写原行、空全文撤回草稿（复用 rewind 墓碑，不改表）、工具结果图片 / 视频进媒体库（AWB / ssh 走 `awb-media`）、Codex 同引擎切模型交给原生压缩、水合清过期来源标注。权限与审批：冷启动按库里权限档与计划模式、脚本投递到不在跑的任务按保存档位起（原先会走 bypass）、Auto 审阅口径改「严重伤害兜底」（不碰「需审批」档与 Server 门禁）、切账号先释放旧 Maker 绑定。打包与工具：打包裁剪（保留 win32 node-pty 预编译、`vec0.dll`、迁移 SQL；要在 Windows 实打一次包）、`bun run ui:check`、`--mock` 演示数据（必须显式 `--isolated=ui-mock`，拒绝 dev 沙箱）、请求失败原因脱敏入日志、可选订阅不打 warn。本仓修复：文本预览「在系统中打开」危险文件改为定位；渲染层流事件补 `turnScope` 类型（上一行 `8bd60e854` 带进来的类型错误）；MCP 服务器弹窗重复的 `onPointerDownOutside` 让「点外部不关闭」失效。放弃 4 条：`70c6c5733`、`8ca467250`、`d3eabb2ff`、`ac443036b`（协同），原因见 2026-10-24 清单 | `9e244c9ad`（main，`v0.1.115` 之后） | `main` |
| 2026-10-24 | `v0.1.108-beta..9e244c9ad` 一口气接入上游 44 条和本仓自修 2 条（用户 10-24 拍板「有用的全接」，协同模式确认不开放）。引擎与工具包：token 速度计量修正（#6324，Claude 计全部工具参数、工具执行停表，Codex 用服务端 output token，收尾不再跳）、Claude 工具参数流卡住时看门狗照常计时、Codex 停掉 4 类无人消费的通知并按 limitId 去重额度快照、spend cap 认作额度耗尽、`call_tool` 无参可省略、helper 数组参数纠错、浏览器截图作为图片交给模型、Windows Agent 浏览器重启不丢登录态（lock 按本仓重算 contentHash）、cua-driver 0.35+ 按 token 定位、cron 半小时夏令时、心跳模式传 model 时按 Server catalog 校验（create / update 两处）。主进程：运行时自关会话后继续派发排队消息、重发首条补回回退锚点、定时任务跑完把目标任务模型写回表（迁移 `0111_scheduled_model_baseline`，按 AWB 切模型口径：写表、下次发送时 `sessionModelStale` 软关重建；上游的选择器投影本仓没有）、Auto 审查对 @ 引用保留用户原话、删任务清「需关注」、报错红点按会话取尾行、后台跑完清旧红点。侧栏 / 右栏：置顶项目可拖动、选中卡片摘要对比度、折叠侧栏优先级排序与展开一致、已归档视图筛选按钮常驻、右栏只收起不卸载且浏览器切任务不重载、菜单弹出动画高亮对齐、主窗口关闭 `isDestroyed` 守卫、PR 状态先回旧值后台刷新、媒体存储 handler 校验调用方。聊天：打字期间放慢流刷新、新消息按回复计数（保住本仓首批只建基线）、Codex 重连卡收起、去「下条：」、Esc 关报错横幅、排队一条时 Ctrl+Enter 插话、提问卡文件 / URL 可点击并保留换行、长截图预览、丢失媒体占位框、分享图含聊天图片、Markdown 搜索命中表格、项目菜单搜索、异步提问卡保留作答并在轮次结束后补发（AWB 下 resume id 经 `claudeResumeSessionId` 过滤）、终端字体 / 字号。本仓自修：AWB / SSH 会话点开脚本 / 安装包只另存不打开（参考上游 `7bfa89e6e`），文件浏览器「在系统中打开」危险文件改为定位。枚举时发现 `git log -- <路径>` 会把 merge PR 简化掉，补判 25 个（手册第 2 步已改） | `9e244c9ad`（main，`v0.1.115` 之后） | `main` |
| 2026-10-17 | 单条直取 `5de80d320`：关闭会把结果发到厂商自家界面、Kwork 里看不到的下游输出能力。host 能力路由表新增 `output-delivery` 路由：Claude 的 `SendUserFile` / `Artifact` 工具、claude.ai Claude Docs 连接器、`artifact-design` / `artifact-diagramming` / `artifact-capabilities` 三个 Skill、`anthropic-skills:docs`，Codex 的 `visualize` 插件；Claude 适配层把 tool 路由翻译成 SDK `disallowedTools`、disabled MCP 翻译成 flag settings 的 `deniedMcpServers`，本地和 cc-manager 远端两条启动路径都带上，AWB / SSH 会话走远端那条。新增 `findUnenforcedCapabilityRoutes`，路由表里有执行不了的规则会被测试拦下。冲突解法：只留本提交自己的改动，同一冲突块里夹带的设备托管 `DEVICE_HOSTED_*`、Bot 技能白名单 `botSkillPolicy`、Codex 历史恢复导出本仓没有，一律丢弃；文案里的 Cindy 改为 Kwork | `c950b5046`（`v0.1.108-beta`） | `main` |
| 2026-10-16 | 异步提问 Codex 侧：接入 `ebf0c1604` 的 `agents/codex`（原生 `request_user_input_async` 出卡，回答在同一轮经 `turn/steer` 送回，跳过不送空答案），Pi 部分剔除。Server 上的 codex 0.158.0 已带这个协议，不用升版本；工具只对模型目录里声明了 `send_user_message_async` 的模型注册（订阅和网关下的 gpt-6-*）。新增 D-87 的 Codex 变体 | `c950b5046`（`v0.1.108-beta`） | `main` |
| 2026-10-15 | v0.1.108-beta 分档清单第二批（B 档、C 档复核、待拍板 2 条、本仓自修 2 条），分 4 条线在 worktree 接入后整合。修复：AWB / SSH 会话编辑计划不再误报保存失败、文件夹 chip 打包下载（本仓自修，不搬上游代码）；定时任务留空模型取 Server catalog 的 startModel（`28afb1e98` 本仓自做）；前置检查语法错误保存即拒、运行判失败（`3e957158e`，Server 新增 RPC `workspace_exec_syntax`，不给旧方法加开关，免得旧 Server 忽略开关后真把命令执行了）；结束信号丢失后排队消息不再卡住（`3422f38e4`）、运行中开 `/goal` 不再被误暂停（`d985aa9c0`）。性能：消息正文按视窗挂载，止住无障碍触发的 content-visibility 崩溃（`a5467dc0c` 完整版，改 preload）、流式派生减少（`26ba3f6b4`）、切换任务按缓存总量淘汰（`93b12d98f`，AWB 会话不按远程任务自愈清空）、超长命令推断产物改为单次索引（`9b200f938`，改写进 renderer `generatedFiles.ts`）。评审与协同：`/review` 分支提交与未提交修改一起审、过期 / 失败仍显示结论（`c707095b6`，改 Server `review_evidence.py`）、Reviewer 子任务隐藏并回流来源任务（`e06d058b4`，多仓证据丢弃）；异步提问先接 Claude 侧（`ebf0c1604`，AWB 透传补 `sessionInstanceId` / `rootCallerAttested`；Codex 侧见 2026-10-16）；协同插话与排队调整（`377eaa69e`，不搬上游远程会话禁插话的限制）；tok/s 新测速算法（`d0d043cbc` 只摘 cc / codex translator，前置 `eaca17e7a` 把 `runningTokenRateHistory` 挪进 maker-shared）。界面：推荐指令（`297c8577f`，main 侧补试按 `awbOneShotResult` 的 `transient` 改写）、Agent 浏览器后台打开（`37385a2b1`，经 `sync.mjs` 补丁重生成）、启动 / 登录日志入口（`ac7be9f73`，登录前只能打开文件夹，不跟「quit 不销毁托盘」）、设置页 Esc 逐层返回（`fb2e1049b` + `419433bf5`）、CUA 更新检查状态（`d14eaac64`）、共享下拉与弹窗外观统一（`7959fc2f0` / `339cde5ad` / `4cd3a4c8b` / `79450f8f3` / `53ee2f7d3`，本仓独有弹窗一并改）、下载器续传头加长度上限（`46f31b8c2` 只摘一部分）、deep link 显示名（`10012d69b`）、SSH 大文件取回进度（`cd064bdef` 通用部分）。放弃：历史分页底座及其上 3 条（前置实际约 7.5k 行，是估计的 3 倍）、`cb6f43e3e`（本仓无此路径）、`f14b2f0db`（本仓无此 bug）、`9ee99e77d`（上游已回退）。新增验收用例 D-81 ~ D-88 | `c950b5046`（`v0.1.108-beta`） | `main` |
| 2026-10-15 | v0.1.108-beta 分档清单 A 档 42 条，分 6 条线各在 worktree 接入后整合，接入 41 条（多数只摘桌面共享部分，每条提交末行「接入 <sha>」并写明剔除项）。主要内容：消息流（中断续跑后工作过程折叠、消息图片加载占位、计划卡重复扫描、切到运行中任务不跳、引用 chip 不露内部 ID、系统卡多语言、Mermaid 复制为图片与聊天图片菜单、分享图表格不出滚动条）；会话卡与状态（子代理启动失败显示失败、Host 已不持有的问答 / 计划卡清理、交互卡处理后清待处理角标、长耗时换算小时与天、Claude 子代理消息不干扰 silent-stop、新建页发送中禁用输入框）；定时任务与目标（空终稿判据、重启后误判忙碌顺延、Codex 空 final_answer 不重复落库、Claude 订阅限额重置后续跑目标、目标不在运行时提醒模型、Codex 普通线程关原生 goals、自动跟进图标显示单次 / 间隔）；输入框与交互卡（空列表项退格、问答卡「输入其他回答」、卡片快捷键不替用户误批、跨引擎有损提示、弹窗点外部不关闭并顺带修 6 个漏网弹窗、查找栏 no-drag）；主进程与杂项（Markdown 预览不卡主进程、迁移缺失单独报错、CDN 响应释放、停帧看门狗、删死代码、`gh auth token` 限定 github.com、AI 命名上限 40 字、导入会话认 Claude 5.5、右栏收起时终端不缩、额度倒计时封顶、登录页叠层与背景色）；协同（删 orca bridge 死状态、Worker 欠回报时 Lead 不提前完成）。放弃 `435434f97`：触发条件是新一轮开始时上一段非后台文本仍未落库，AWB 下 Codex 按 `agentMessageId` 换段先落库、Claude 每轮 done 都落库，本仓没有宿主生成的提示文本和 `runtimeRecovery`，触发不了 | `v0.1.108-beta` | `main` |
| 2026-10-10 | 设置页布局：接入 `612cdb7a0`。左侧「← 设置」大标题不动，右侧内容不再预留 56px、贴 46px 标题栏起排；返回箭头换 28px 圆形按钮，带「返回」提示与按压反馈。`32df3909c` 的 `SettingsContentHeader` 仍不接（用户 2026-08-27 否决两侧一起贴顶）。上游设置内嵌插件目录（`ghosts` 页）、共享任务、存储、Cindy Make、灵动岛不接 | `v0.1.101-beta` | `main` |
| 2026-10-10 | 草稿页任务建议：接入 `HomeSuggestionList` / `homeSuggestions` 与 ChatInput 的 `previewPrompt` 悬停预览，取代「快速开始」四张卡片。内置建议改写为 17 条 Server 工作区里做得到的事（不接上游本机电脑类、照片类、Cindy 插件 / 源码类条目），id 与上游重合的沿用上游文案。不接：插件推荐（`pluginHomeSuggestions` / `pendingPluginSuggestion`、`ghosts.recommendationsSync`，本仓没有本机 Ghost 插件推荐）、`onMutationLockChange`（本仓草稿页填入沿用原快速开始的写草稿方式）、硬件动作闸门（本仓没有 WorkLouder）。同时补齐草稿页外壳、插件页与插件详情（含本仓 `AwbClaudePluginPage` / `AwbClaudePluginDetailView`）、技能首页 / 市场列表的 `app-wallpaper-surface`，草稿页标记从内层 `<main>` 挪到外壳 | `v0.1.101-beta` | `main` |
| 2026-10-09 | 壁纸：接入 PR #5330（`c34187fa67`）、#5514（`2f8ed15f1c`）、#5530（`642e5be675`），按 v0.1.101-beta 终态逐文件三方合并，不逐条 cherry-pick（中间版本带约 8MB 废弃素材与大量无关上下文）。设置 → 外观加壁纸区：无 / 三张内置场景 / 自定义 PNG·JPEG·WebP（20 MB）或 MP4（100 MB），静态 / 动态、可见度、模糊；设置存 `appearance-settings.json` + `custom-wallpaper.json`，媒体进 `cindy-media/client-wallpaper` 作用域。内置三张场景不用上游 Cindy 素材，改为《海猫鸣泣之时》风格的蔷薇庭园 / 肖像大厅 / 黄金乡（用户拍板），id 与文件名沿用 `cindy-window` / `cindy-studio` / `cindy-dream`，文案用 `{{appName}}`。不接：CDN 高清视频一支（`wallpaper-video.ts`、`ensure-wallpaper-video` IPC、`useWallpaperVideoTier`、清单与发布脚本；依赖本仓剔除的 `guardedOutboundFetch`，官方场景本就随包）；上游独立侧栏 / ghost-panel / bots / cindy-make / iOS 模拟器窗口里的壁纸接线（本仓没有这些子系统）；资源用量窗口的类名（本仓没有）；blobStore 只加 `scope`，不带上游流式 `writeBlob`。`extractIpcError` 随上游挪到 `shared/ipcError.ts` | `v0.1.101-beta` | `main` |
| 2026-10-09 | 模型参考价：openai / anthropic 两家按 v0.1.97 的价格翻译进本仓 v1 注册表（上游已是 v5 结构，注册表本身不接）。补齐 gpt-6 系列、gpt-6.1-sol、gpt-5.4-pro / 5.5-pro / 5.6-cyber、claude-opus-5-5、claude-fable-5-1，并更新 gpt-5.6 系列、claude-opus-5 / 4-8、claude-sonnet-5 的价格；一致性测试带上上游对 gpt-6 系列与 gpt-5.6-cyber 的同一份豁免 | `v0.1.97` | `main` |
| 2026-10-08 | v0.1.94 分档清单 B / C 档全接：范围 `351cf5bd4..v0.1.94` 的 B 档 99 条、C 档 111 条与 D 档重审改判 9 条，连同 D 档里的通用前置与审查找出的清单外前置，逐条审查定接法后分 11 条线各在 worktree 接入、再统一整合。B / C 档接入 137 条（含只摘部分、按本仓语义重写），每条提交说明写「接入 <sha>」与剔除项。主要内容：Codex 编辑重发 / 回到此处改走原生 `thread/fork`，执行节点镜像内置 Codex 升到 0.158.0；cc-mgr 协议升到 v6，节点接受 v5–v6 客户端；统一模型选择器（新建草稿页仍锁单引擎）；审批状态机、Auto 档统一裁决与授权历史恢复、Codex 0.158.0 原生复核策略；任务标签（只存本机，agent 经 `kwork_helper` 自助打标签）；设计系统 DS-1～DS-12 与 `packages/design-tokens`；设置搜索、存储页、数据库清理、Windows 开机自启；消息流整条链；侧栏性能；自动化物化索引；用量卡片；电脑控制与浏览器按次代理；本地迁移统一编号 `0102`–`0109`。执行中改判不接：`96dcfad99`（缺上游 historyView 框架）、`635977dd9` / `b43ee771a`（产品模式不装本机 Codex）、`73af3756b`（经典 Remote SSH）、`bb99c5cc9`（Cindy Art Ghost）、`76759c3db` / `11a380099` / `87367262b` / `2128cd45e`（建在本仓没有的运行时投影、本机模型目录或 V4 注册表上）、`34c2bffdf`（缺会话运行时控制基座）、`6678fd383` 链、`cd0574251`；判已包含：`54bbf3abc` `47789a305` `0672520d7` `2fb198027`；`7d7703ae1`、`ab910c7fa` 推翻各自的空提交后接入。Codex 压缩换窗 Chain A（`ed816d1ed` 等）与 `4109c63de` 另立项。未接条目与原因见接入清单「B / C 档」节 | `v0.1.94` | `Kwork`（整合分支 `task/cindy-bc`） |
| 2026-09-30 | v0.1.94 分档清单第七批（A 档收尾，试算有冲突的小修复）22 条，分四组各在 worktree 先审再接，接入 17 条：`b03271d13` / `917e97655` 有任务在跑时延后弹出更新横幅、任务再跑时收回〔只管横幅何时显示，更新检查与下载逻辑不动；`6b3f7984b` 说明里「没有 cindy-updater」是错的，本仓有 `client/apps/desktop/cindy-updater/`〕；`e4d399869` 打开左上角菜单时收起按钮提示；`a4d4200db` 启动画面品牌区不再缩放跳动〔上游夹带的数据库瘦身清理进度 UI、SSO 候选层测试丢弃〕；`1ed7e9c96` 权限弹窗把 PowerShell 命令按 bash 格式显示〔Pi 部分丢弃〕；`6c0a12dd3` handoff 提示条文字色改走主题变量〔ContextCapacityRing 本仓已重构过，不用改〕；`951caf17f` 侧栏筛选弹层禁横向滚动〔UnifiedModelRail 本仓没有〕；`cdbfc4a68` 对话任务顶栏也显示分支与 PR 徽标〔AWB / SSH 经 `awbSessionGitContext` 转发 Server，不区分项目与对话〕；`aeb35f919` 消息操作栏相对时间跟随应用语言〔只接桌面 hook，移动端与 maker-shared 里桌面无调用的函数丢弃，保留第四批 `64a20d1ab` 的清残留行为〕；`09e4888f6` 右侧栏加页签失败按错误码弹提示〔保留本仓 terminal 分支〕；`cf261e399` 自动化空态文案去掉引擎名〔本仓文案与上游前后都不同，直接改成目标文案〕；`c6aecf8dc` 媒体落盘前核验已有副本哈希；`05a0d3188` 打开路径失败统一处理、IPC 生命周期噪声不弹错〔保留本仓远程文件分流〕；`24a7f9167` 截图复制改走主进程原生剪贴板，失焦不再失败；`2f169d6ae` 自动操作设置页异步探测电脑权限；`6a9e5be9b` / `7f9ff40b7` send_to_session 说明补齐、放宽非 UUID 会话 id。放弃 5 条：`2051f6ba6` / `77ccdc239` 改的是本仓没有的多账号切换菜单（转 D）；`683d63024` 实为查找框整体改写、`b9a115c9b` 依赖伙伴子系统的模型加载机制、`750ee60e6` 缺技能页一串前置（转 C 档「第七批缺前置」）。同时按用户拍板：项目知识注入不接，`c39f21e3d`（Ghost 沙箱）转 D |
| 2026-09-30 | v0.1.94 分档清单第六批（2026-09-30 重审改判的通用修复）20 条，分四组各在 worktree 先审再接，接入 14 条：模型显示开关按账号分开保存、同步通道首窗前就绪、异常退出后开关点了不生效、子 agent 模型选择不再显示推理强度（`f81447c22` `ac87ff39e` `cbcbe6664` `7cd496e3a`）；Codex 计划对账读持久化快照〔Claude 的 TodoWrite 仍读近段历史，两个引擎都保留〕、Codex 账号用量上限提示、错误横幅剥多层供应商 JSON（`e6d887c5d` `620800b40` `316e06bee`）；侧栏可选 worktree 徽标〔放行 AWB，AWB 的 worktree 不提供本机打开〕、排队消息编辑不冲掉重试来源、回到此处预览承诺不改文件时确认也不改、弹窗点遮罩不再关闭（`1ab1828ec` `07a1acfd3` `3a7de7ce4` `c0ba10a19`，后三条只摘通用部分）；侧栏自动化索引查询缓存与 DB worker 读写让路、慢查询诊断、静默检查型自动化补发最终结论（`6befbed70` `8538a2273` `e56e3f885`，只摘通用部分）。未接 6 条转 C 档「第五、六批缺前置」：`96dcfad99` `bf24d6ffb` `63e8f2de5` `97799e675`（只留测试）`1fbcdeac5` `696b692ce` | `v0.1.94` | `main` |
| 2026-09-30 | v0.1.94 分档清单第五批（token 速度浮窗线）7 条全部接入：`ea47184c0` Workflow 运行时状态栏显示等待进度〔AWB 会话放行，原先被远程门禁挡住〕；`2451b101e` 生成速度可展开历史浮窗并固定常驻，`fa8e08681` `c39f36387` `5aa0b9bd1` 三个小修〔保留本仓重连时隐藏速度，补接 `ade6f398c` 当时因缺浮窗未接的部分〕；`b7a70f302` 60 秒无新样本收起速度、Codex dispose 先发强制退役通知、卡死看门狗诊断日志、切账号期间不重配远端 MCP〔不引入 retiringHosts，摘掉依赖 `a183498a0` 的 hasUnsettledTurn，电脑控制的新测试缺前置不带〕；`37bbc8a5f` Claude 有子 agent 时父级速度改在请求边界判完整。新增验收用例 D-32 |  `v0.1.94` | `main` |
| 2026-09-29 | v0.1.94 分档清单第四批（试算零冲突的小修复）A 档 12 条，接入前逐条对照本仓现状与本仓碰过同一处的提交审查，未发现与本仓已定做法相反的改动，接入 11 条：`193e9c0c2` 打开缓存目录时目录缺失先建再开；`a695e0892` / `6e114a357` Codex 测试稳定化；`64a20d1ab` 消息时间缺失时清掉残留相对时间〔只接 hook 两行；上游测试依赖本仓未接的 `aeb35f919` 多语言版 hook，按本仓签名新写一条同场景测试〕；`eedec22b7` 电脑控制按任务记住不支持的光标能力；`57f3cfc3d` 查找框不打断输入法并修正 findNext 语义；`a26ff7b66` 删死代码 effortMapping.ts；`c536763a7` 灵动岛流式文本增量处理；`5be8c3087` 快捷键键帽圆角统一 4px〔丢弃 `client/docs/design-rules` 三份文档改动，依赖本仓未接的上游 DS-1～DS-9 设计治理系列，随设计系统批次接〕；`83b4eb56f` 新建任务分支菜单搜索〔丢弃本仓不存在的 design-inventory.md〕；`07eac8958` rename_sessions 确认 token 抽公共模块（`-m 1`）。不接 1 条：`5310f4e7e` 只改一个测试标题，该测试与被测的冻结内置插件策略来自上游伙伴子系统 `f045326f1`，本仓没有。 | `da94e838e`（`v0.1.94`） | `main` |
| 2026-09-29 | v0.1.94 分档清单第三批（侧栏）A 档 12 条，接入前逐条对照本仓现状审查，接入 6 条：`a43b75abe` 自动续跑成功后收掉过期错误红点；`9406fed1e` 刚看过的任务离开前保持优先级〔钉住改到提交后写回，点击钉住与排序同用 displayRunningSessionIds；丢弃上游冲突块里夹带的设备分组〕；`e788bc242` 通知标题从完整会话快照解析〔只新建 `findSessionNotificationSession` 纯函数，不引入上游 bots 带来的通知分发、device-link 与灵动岛门控〕；`a0f65f93b` 按创建时间排序〔保留默认优先级排序与项目手动顺序，丢弃按设备分段排序〕；`6f941aa8c` 整理菜单改七行子菜单〔用户拍板整套接：全部配图标、选完不关、重置筛选不含任务状态；摘掉 Pi、按设备分组、device-link 项目顺序账本、Agent→Harness 改名、上游设计文档〕；`2aa395762` 菜单文案与任务状态图标。不接 4 条：`a79e1a801` 本仓归档/删除本就不刷新活跃时间，新增逻辑带 `!remoteHostId` 门禁在 AWB/SSH 不执行；`2434a25e3` Worker 过滤本仓已有，其余改的是本仓没有的上游项目模型；`6c62c5150` 改的是本仓没有的 Work Louder 键盘任务观察器；`472d1065c` 移除错误红点，与 1.0.0 已公告的「失败红点可点掉」相反（用户拍板不接）。缺前置转 C 档 2 条：`ab910c7fa`（收益靠 `70c920f86`，照搬会让无会话 AWB/SSH 项目消失、破坏回复完成上浮）、`2fb198027`（前置 `dfc5264b8`，ProjectsSection 冲突 11 处） | `da94e838e`（`v0.1.94`） | `main` |
| 2026-09-29 | v0.1.94 分档清单第二批 A 档 42 条，接入 34 条：会话状态（`814e5548c` embedding INVALID_MODEL 熔断、`dcc1392d0` 搜索时间筛选用例、`1b379ba5d` 会话来源启动边界冻结、`ebcb181a5` 标题钩子取真实用户文本、`bc6e22fdd` memory scope key git 归一化〔丢弃 pi 与 integration 分层〕、`139e081d3` 报错跟随界面语言〔每轮 wire 消息前置界面语言说明，不落库；丢弃 mobile / device-link 透传 / 会话重放 / writableDirs / Cindy Make；补齐五语言 `ipcError.INTERNAL`〕）；输入与消息流（`c2ff16256`、`443f338fe`、`f68215222`、`6bcea6358`、`341ff3957`、`4dd95d863`、`5668df594`〔保留本仓 `codexSubagentDisplayName`，不接 `formatAgentTaskTitle`〕、`1b5c1e916`、`08e95629d`、`ade6f398c`〔剥离依赖 RunningTokenRatePopover 的部分〕、`3ea2d7eae`）；引擎与模型（`1be7b9bcf`、`a488c999e`、`2b17ebcd4`、`d0f337b19`〔源码已有，只补用例〕、`4db3de30d`〔不接 system-shared 凭证降级确认〕、`c13bffc45`〔只接 translator + model-access-error〕、`c43335b8f`、`b36144471`）；文件与 Review（`a1af4c20f`、`aa4f069c6`、`ff8794746`〔替换本仓 queueParentRefresh，保留 AWB resync 短路〕、`5e7c12191`、`545383791`、`df8ff6d2b`、`14a7eea52`、`62cd2bfda`〔只接版本互删与 mtime 精度，「取消后误重试」依赖本仓没有的 owner scope + AbortSignal〕、`1f63ff9c1`）。不接 1 条：`c00431c56` 目标测试与被测模块本仓都没有。缺前置转 C 档 7 条：`f3ca85913`（model-window fail-closed）、`2eea72cd2` / `7e975176b`（owner-change-shell 认证网关）、`316b2828d`（sessions:update 底座）、`60bee530e`（媒体生成分发子系统）、`57f93c9be` / `91ba1de1c`（统一模型面板）。遗留：Server `fs_read` 判二进制不识别 PDF 头，与 `545383791` 同类问题未修 | `da94e838e`（`v0.1.94`） | `main` |
| 2026-09-29 | v0.1.94 分档清单第一批 A 档修复 27 条，接入 18 条：会话与重连（`c3ed73cd4` 加载更多锁死、`50079b1b7` 上游流断自动重连、`219ccc685` 交互边界后同段回复不再重复落库〔去掉本仓没有的 agentMessageId 身份透传，只保留「交互行仍是最后一条」窗口〕、`afc8f968f` 自动恢复期间不发完成通知、`0e3545f34` 无错误码的服务不可用也重连且鉴权/额度类不重试〔只接共享部分〕）；工具循环与 Codex（`1b4ef81bb` 正常轮询不判死循环〔剥离三方合并夹带的契约错误第 4 层等前置〕、`6bba06150` Codex 原生 collab:wait 豁免〔分档时误判为 Orca MCP，实为 Codex 自带 multi_agent 协议〕、`6ef63428b` 回归用例、`c98b1fd45` exec 续接误报〔改回本仓 YIELDED_EXEC_CELL_RE，不夹带 #3763〕、`d432f6808` 确认卡串线/提交丢失/提前完成）；本地数据（`1c6385d74` `.returning()` 回传真实命中行、`abf10fc7c` CAS 改 `.run()`、`0721f493e` 固定 effort 不写 null〔修在 `persistSessionFields` 收口，不吃上游 `register.ts` 的 handleSetModel 重构〕）；自动化（`d2f5a9c13` 切引擎丢弃旧模型路由〔`assertModelAvailable` 改按清空后的值校验〕、`25a437cc0` cron 夏令时）；界面（`257597b8c` / `be65ebe86` 消息流贴底、`967e959c7` 唤醒后恢复最大化）。不接 6 条：`4ad3f2c78` 本仓 `isVersionStrictlyGreater` 已有同等防降级；`10c2ecfef` / `91c10ae3d` 只改原版登录页链路，产品模式走 `LoginPage.awb.tsx`；`662801291` 被 `0721f493e` 的收口覆盖；`f50c58dfc` 本仓 FTS 是 0095 trigram 方案，没有 CJK 分词 TEMP 触发器；`c61a4b4ee` 延迟重启闸门排除带 remoteHostId 的会话，AWB 不触发。缺前置转 C 档 3 条：`0ce888f20`（vendorTurnGeneration 子系统）、`dfc5264b8`（useRemoteSessionScheduleInfo）、`0f65d9823`（更新渠道失效机制 + zip 摘要信任锚，只接 Rust 会让 win32 更新失效） | `da94e838e`（`v0.1.94`） | `main` |
| 2026-09-16 | `c3814d6d8b`（PR #3476）单条直取：修流式出字时产物文件卡每批 token 重挂、把整页文字拽得上下跳——改为工具完成后才查盘、按内容指纹增量 stat、内容未变的卡片复用引用（`GeneratedFilesCard` 加 `memo`，`MessageStream` 加 item 层引用复用，`generatedFiles.ts` 加 `ready` 与可见指纹）。连带上游 main 侧给失败工具结果补 `<tool_use_error>` 标记（本仓该 wire 不传 `isError`，卡片另有结构化 status 判断兜底）。cherry-pick 零冲突，上游三个测试文件（153 条）一并带入 | `57a266872`（`v0.1.66`） | `main` |
| 2026-09-07 | Codex 引擎线整线追平（按文件而非按 PR）：`agents/codex/**`、`maker-host/codex-*`、三个 bridge 包、`model-providers` 整包 + catalog JSON、`provider-route` / `active-catalog` / `provider-access-policy` / `model-plane` 依赖链；新增 `yielded-exec-cell.ts`、`localDb/codexPlanState.ts`（drizzle 0096）、`codexExecFunctionAdapter.e2e.test.ts`、`codexAuthIsolatedSandbox.test.ts`。本仓没有的两个上游子系统按门禁口径剔除：视觉桥、本机 Ollama / local-connect | `57a266872`（`v0.1.66`） | `main` |
| 2026-08-27 | A 档 51 条（Claude 引擎护栏、启动与 Windows 稳定性、会话与消息流、模型与来源、自动化任务与 MCP、界面细节、主题色阶改版） | `351cf5bd4` | `sync/cindy-a-tier` |
| 2026-08-28 | `de7083def`（PR #3128）：运行中状态栏显示生成 tok/s，速率不可靠时回退累计 token | `351cf5bd4` | `main` |
| 2026-08-27 | B 档接入 61 条、落地 60 条（`69d417d21` 接入后整条撤回，另 6 条未接，依据见下表）：ToolSearch 白名单 + 协议 3→4、多租户隔离、Claude 译码与子代理、侧栏改版整线、输入框与消息操作、性能与存储含迁移 0092/0093、kwork_docs 走 fsBridge、kwork_helper 会话队列、Review 授权中断收尾、翻译补全、重选文件夹恢复隐藏项目 | `351cf5bd4` | `sync/cindy-b-tier` |
| 2026-08-28 | C 档批次 1 · 侧栏排序整线 7 条（`a9241731c` → `426c68062` → `27878048d` → `74b08e42a` → `687e6ac91` → `74812cc76` → `6f5658f4b`）：四档优先级排序与「看完再置顶」、项目手动顺序拆成独立维度、平铺列表自动任务聚合、刚发送即按运行中排序；`liveTaskPriority` 迁入 `packages/maker-shared` | `351cf5bd4` | `sync/c-1` |
| 2026-08-28 | C 档批次 2 · 工具循环护栏按 sidechain 模型判定（`846fa0590`）：护栏适用性改为按每个 sidechain scope 的实际模型判定，DeepSeek 前缀由 `deepseek/` 放宽到 `deepseek`，修掉裸 `deepseek-v4-flash` 护栏不生效、以及 Claude 主会话挂异模型 subagent 被误判硬中断两个现存问题 | `351cf5bd4` | `sync/c-2` |
| 2026-08-28 | C 档批次 3 · 会话层修复 8 条（`e679d626a` → `c53e06d9d` → `dc76eca5a` → `2ad9d2de3` → `584a13bd1` → `4be8eb2a3` → `67afe4914` → `d67baa871`）：排队 drain 留痕、发送后继续跟随最新消息、图片附件保留 Host 管理 URI、流中断不再误报 OpenAI API error、任务预览不跳回上一轮、status 广播用持久化真值、提问卡跨 turn 可作答、暂停回复不重复持久化。`6ccc880f4` / `e6225fb52`（上下文溢出换窗）未接，拆出单列 | `351cf5bd4` | `sync/c-3` |
| 2026-08-28 | C 档批次 5 · UI 零碎 3 条（`52050d269` → `4a5dccb3d` → `726f52f0f`）：隔离实例落在正式 profile 启动即拒绝、DEVICE_MISMATCH 只登出本进程不删盘、侧栏 PR 徽标按行底色取色并打未解决角点、浅色侧栏玻璃 0.90→0.85。`OFFICIAL_USER_DATA_DIR_NAMES` 改为从 `BRAND_IDENTITY.userDataDirNameByRegion` 派生。`c3f1e6a57` / `adb363905` 未接（拆出单列），`612cdb7a0` 当时判为与本仓 `04b0e8a7c` 等价未接，2026-10-10 补接 | `351cf5bd4` | `sync/c-5` |
| 2026-08-29 | C 档批次 7 · 子代理任务卡（`3b8d01b86`，减法摘取不 cherry-pick）：面板改紧凑列表并拆出会话流详情，`subagent_runs` 加 returned_result / returned_result_empty / returned_result_truncated / cost_usd 四列，迁移由上游 `0093_parched_switch` 重编为 `0094`（本仓 idx 93 已占用）。丢弃 Pi 侧全部改动；全文子对话是 Pi 专有能力，AWB 恒判不支持 | `351cf5bd4` | `sync/c-7` |
| 2026-08-29 | C 档批次 5 余留 · 审查面板来源统一（`c3f1e6a57`）：手动选来源与「从消息看这轮改动」合成一个可持久化 descriptor，定位（jumpTarget）与数据源解耦，能力由来源派生。切走再回来记得看的是哪一档、哪个文件；历史消息快照下提交 / 推送 / 丢弃 hunk / 复制 git apply / 富文本预览全部置灰并给出原因，不再对着当前磁盘写；跨会话审查 worker 轮次时来源下拉置灰。嫁接保留 5 处 AWB 定制，其中轮次审查的远程闸门**反向开出 AWB 例外**（上游一律禁远程）。旧 `turnTarget` 数据由 `migrateLegacyTurnTarget` 吃掉 | `351cf5bd4` | `sync/c-5b` |
| 2026-08-29 | C 档批次 8 · 输入框推荐提示词整线 4 条（`f97944a3b` → `1d2383b12` → `c723fd3c7` → `b62bdaf66`）：一轮回复结束、输入框空着时浮出下一句建议，右侧带 Tab 徽标，按 Tab 或点徽标采用，可见时发送按钮直接可用。推荐由 `promptRecommendationStore` 按 session + revision + requestSeq 归属，Stop 记账下沉 main ledger。原文档记的「判据依赖语音草稿」阻塞已不成立——`voiceInput` 在 ChatInput 里已 0 引用，`hasVoiceDraftText` 整个字段去掉。辅助模型链路：`title-one-shot` 加 `OneShotOpts`，`awbOneShotResult` 在桌面侧把 system 段拼进 prompt，**Server `model_oneshot` 一行未改**。开关做成设置项默认开，真源在 main 的 `prompt-recommendation-settings.json`（按账户隔离），不用上游的 renderer localStorage | `351cf5bd4` | `sync/c-8-clean` |

## 接入标准

- **能直接接就直接接。** 以用户批准的上游 PR、固定 SHA 及相关前置和修正提交为准，优先挑取原提交。遇到路径映射或冲突时，逐段移植原实现和相关测试。入口、组件、样式、顺序、默认状态、文案、交互和可达的边界都沿用上游。
- **必要适配放在接线边界。** AWB／SSH 的运行位置、模型目录、账号隔离、文件取回、权限和持久化以 Kwork 的实际链路为准。先确认原实现在哪一处接不上，再在那一处适配。逐条记录保留了哪些原实现、适配发生在哪个文件、原因是什么。任何影响用户所见或所用的差异，包括改入口、改布局、少动作或改默认值，都先提交用户拍板，并在清单链接该决定。
- **请求接入一个行为时，同时接完整入口。** 从用户操作追到负责写入或执行的代码，再核对重启后、失败时和权限不足时的结果。遇到整条 PR 只能取其中一部分，单独记已接行为、未接行为和原因。对照上游当时的测试和后续修正，确认需要的依赖有没有漏掉。
- **有界面就核对实际渲染。** 用同一场景、数据、窗口宽度、主题和界面状态对照。优先复用上游组件和样式，入口位置、布局、间距、行高、视觉、文字和按钮操作都与上游一致。用户已批准的差异按记录核验。收件箱这类可折叠列表至少核对打开、展开、折叠和行内操作，并留实机图及运行 SHA。上游无法启动时用固定版本源码、样式或 PR 截图作参照。尚未拿到 Kwork 实机证据就标「界面待验」，记录具体未验证的状态。
- **逐项记账。** 每条留存「PR／固定 SHA、上游行为与代码位置、Kwork 对应入口、直接复用或适配及理由、验证证据、剩余差异」。组件单测、类型检查、落点门禁和实机验收分别记结果。跳过或中止的步骤留待验标记。

## 为什么是「挑着合」而不是整仓 merge

`client/` 并入本仓时历史被压成一个提交（`6f5c129`），与上游**没有共同祖先**。因此：

- **不能** `git merge upstream/main`（无共同祖先，且两边都在改 `apps/desktop`，一次合 701 个提交会把 AWB 接线打穿）
- **不能** 用普通 cherry-pick（同样依赖共同祖先）
- **能** 用 `git cherry-pick -x -X subtree=client`——`subtree` 策略不需要共同祖先，自动把上游根路径（`apps/desktop/...`）映射到本仓 `client/apps/desktop/...`

## 流程（每次接一个 Cindy 小版本）

### 1. 加上游 remote 并拉取

```bash
git remote add upstream https://github.com/makecindy/cindy.git
git config remote.upstream.promisor true
git config remote.upstream.partialclonefilter blob:none
git fetch upstream main --tags --filter=blob:none
```

- `--filter=blob:none` 必须加：全量 pack 太大，网络不稳会传一半断掉（报 `invalid index-pack output`）。过滤后只拉 commit/tree，blob 按需小包取，断断续续也能拉完。
- 拉完 `git rev-parse upstream/main` 即为上游最新。
- 分档前把本轮范围的 blob 一次批量拉下来。不拉的话，闸门的 content-warn 和 `git log -S` 会按需逐个向 GitHub 取 blob，几百个 PR 跑到超时：

```bash
git rev-list --objects --missing=print <上轮 tag>..<本轮 tag> -- apps/desktop packages | grep '^?' | cut -c2- > missing.txt
split -l 800 missing.txt chunk_ && for f in chunk_*; do git -c fetch.negotiationAlgorithm=noop fetch -q --no-tags --no-write-fetch-head --filter=blob:none --stdin upstream < $f; done
```
- **必须先 unshallow**：本仓原本是 shallow clone，`.git/shallow` 的边界提交处 git 看不到父提交，`git show` 会把整棵上游树当新增，范围计算也会把 fork 点之前的老提交算进来（实测虚高到 2727 提交 / 905 PR，实际是 1570 / 381）。

```bash
git fetch upstream --unshallow --filter=blob:none   # 已执行过一次，之后保持
git rev-parse --is-shallow-repository               # 必须是 false
```

### 2. 枚举功能单元

**单元是 PR，不是 first-parent 提交。** 上游会把带嵌套 merge 的特性分支合进 main，`git log --first-parent` 只看到最外层那个 merge，会漏掉一半功能（实测 `996fa57f` 标题写「Claude 工具循环护栏」，实际带进 1785 个提交，里面裹着「纯文本模型视觉桥」等整批功能）。

枚举 PR 单元**不能加路径过滤**：`git log ... -- apps/desktop packages` 会做历史简化，把一部分 merge PR 整条省掉（2026-10-24 这样漏了 25 个，含 token 速度修复 #6324）。先不带路径列出全部单元，再逐个用 `git diff <sha>^1 <sha> -- apps/desktop packages` 判有没有桌面改动。

```bash
# 标题以 (#N) 结尾的 squash 提交 + Merge pull request #N 的 merge 提交 = 全部 PR 单元（不带路径）
git log --format='%h|%cs|%P|%s' <上轮基线>..upstream/main | grep -E '\(#[0-9]+\)$|\|Merge pull request #'
# 逐个筛出有桌面改动的单元
git diff --name-only <sha>^1 <sha> -- apps/desktop packages
# 兜底：first-parent 上不挂 PR 号、但改了桌面的直接提交也要列进来
git log --first-parent --format='%h|%P|%s' <上轮基线>..upstream/main

# 只列落点文件，用于预筛
git log --format='@@%h|%cs|%s' --name-only --no-merges 764d0b942..upstream/main -- apps/desktop packages

# merge commit 上 git show 默认不出 diff，会把干净度误判成「干净」
git diff <sha>^1 <sha>
```

### 3. 先跑落点闸门，再读剩下的 diff

**不要一上来就逐条读 diff 分档。** 按落点归因的那部分是机械的，先让脚本刷掉：

```bash
git log --format=%h 764d0b942..upstream/main -- apps/desktop packages \
  | xargs scripts/upstream_gate.py check
```

判据是 [`上游拒收清单.txt`](上游拒收清单.txt)，输出三种判定：

| 判定 | 含义 | 怎么处理 |
|---|---|---|
| `REJECT` | 落点在产品模式下不会被执行（已藏入口 / 本仓没有的子系统 / 已换 flavor 的 runtime） | 整条仅涉及上游专属场景时进 D 档。Kwork 另有对应入口时，沿实际入口核验 |
| `WARN` | 能接，但照抄一定出事（drizzle 编号、`cindy-brain` 改名、preload 合空） | 读 diff，按手册对应的坑处理 |
| `REVIEW` | 没命中任何规则 | 读 diff，按下面四档判 |

清单误杀了就删掉对应行，不要绕过脚本跑。往清单里加行的判据只有一条：**这段代码在
AWB 产品模式下不会被执行**；「看着用不上」不是判据，那是 C 档。

对 `WARN`、`REVIEW` 和 Kwork 有对应入口的 `REJECT` 条目，读取完整 diff。

```bash
git show <commit-sha>
# merge 提交以第一父提交为基点读 diff
git diff <commit-sha>^1 <commit-sha>
```

修复和改进在分档时按[现状核验规则](上游接入独立复核.md#分档时核验-kwork-现状)逐条确认 Kwork 是否有同样的问题或缺口。

| 档 | 含义 | 例子 |
|---|---|---|
| **A 要** | Kwork 已确认有同类问题或缺口，且能直接接入的通用修复或小改进 | 内存 fail-closed、用量快照、续跑修复 |
| **B 改写后要** | 功能有用，但必须接到 AWB 目录 / 账号登录 / cc-mgr 协议 | 模型目录、审批确认卡、图片附件 |
| **C 以后再说** | 有用但不急，或体积大 / 冲突面大 | 插件批准 receipt、auto-review、侧栏重设计 |
| **D 不要** | 与产品路线冲突 | IM（飞书/微信）、Cindy 云订阅、SSH remote、移动端 |

**AWB 会话对应上游的「本地会话」，不是上游的「远程会话」。** 判档和改写时按这条读上游：
Claude 跑在 Server 上，工作区、附件、`.claude/`、文件读写全在 Server，那就是 AWB 会话的
「本机」，桌面端只是 UI。上游为 remote host（SSH）加的限制默认**不适用于 AWB**，接之前
先问「上游本地会不会这样」——照搬 remote 分支会把 AWB 上能用的功能拦掉。踩过的坑：上游
对远程会话一律拒收本机文件附件（`REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED`，注释自陈「完整
修法是上传到远端」），而 AWB 早就有上传进工作区的完整链路，接进来后拖拽图片直接发不出去。

**默认落 C。** 要升 A/B，写出产品模式下实际执行的入口和用户收益。修复或改进同时带上已确认的缺口及证据。证据不足的条目留在 C，标明待核验的条件。

D 档不是永远拉黑，只是默认不进 Kwork；以后若决定吃某个主题，改档并记录。

### 3.5 分档清单交用户拍板

分档清单写进 `docs/plans/` 后停下，交用户拍板，**A 档也一样**。给用户：每档条数、A / B 档逐条一句话（改了什么、用户能感知到什么）、待拍板项和推荐。用户逐档明确说接哪些之后，才开第 4 步。只批了哪几档就只接哪几档。「开始接入」「走起」只授权到分档为止，不是接入令。

修复和改进逐条附上 Kwork 的实际入口、核验证据和结论。

### 4. 开任务 worktree，cherry-pick 选中项

相关入口在分档后发生变化时，用最新 Kwork 复查缺口再挑选提交。已覆盖的行为写回清单。

```bash
git worktree add -b task/cindy-<版本> .task-worktrees/cindy-<版本> main
cd .task-worktrees/cindy-<版本>
git -c rerere.enabled=false cherry-pick -x -X subtree=client <commit-sha>
```

- `-X subtree=client` 是核心：自动做路径偏移，不用手动搬文件。
- 在同一获批批次内，按依赖和主题顺序接入。用一份清单复核全批，一次交付结论。
- 优先挑带 `(#issue)` 的完整修复；避开 `WIP:`、`fix: address review` 这类半成品提交。

### 5. 冲突处理

- 只解本批要的文件。
- 碰到 AWB 登录 / 品牌裁剪相关文件，按我们的语义保留（例如上游改的供应商目录，我们模型走 Server catalog，就保留 catalog 口径）。
- 解完 `git add` 后 `git cherry-pick --continue`。

### 6. 接入验证

先跑出口闸门。它拦两类事故：**接进来了产品模式下不执行的代码**（解冲突时「我们侧为空、
上游侧有内容就整块取 theirs」最容易漏），以及**悬空 import**（上游整份替换某个文件时，
把它对「我们从未接入的模块」的 import 一起带回来——落点干净、单测也跑不到，直到起 dev
才炸，2026-11-06 #7141 就是这个）：

```bash
scripts/upstream_gate.py diff Kwork..HEAD    # 命中 REJECT 或悬空 import 退出码 1
```

只对上游接入分支跑；我们自己改门禁代码（藏新入口）时命中属正常，不要跑这条。

悬空 import 的判据：变更过的非测试源码里，`from './x'` / `from '../x'` 必须解析到仓库里
的文件（`?raw` 之类按目标文件是否存在判断）。测试文件和 `scripts/fixtures/` 不扫——那里的
内联 fixture 字符串会被误判。

类型检查和单测按同一套命令比对接入前后的失败集合，清零新增错误。

上游接入属于跨 package 改动，**必须跑 desktop 全量 typecheck**（AGENTS.md 允许跨 package 时跑，先 `ps aux | grep tsc` 确认没人在跑）。单包 typecheck 看不到 renderer 和 main：2026-11-06 那轮只跑了单包，desktop 留下 300 个类型错误，其中 `Cannot find name` / 方法不存在的都是运行时必抛的错（登录后主界面崩、思考块不落库、费用记不上），全部是合完才被用户撞到。

```bash
# desktop 全量 typecheck：接入分支与接入前基点各跑一次，新增错误必须清零
cd client/apps/desktop && bun run typecheck

# 其它改到的包
bun run --filter <包名> --if-present typecheck

# 单测：接入改到的全部测试文件 + desktop 全量单测，与基点逐条比对失败用例
ELECTRON_OVERRIDE_DIST_PATH=<主检出>/client/node_modules/electron/dist \
  bunx vitest run --maxWorkers=4 --reporter=dot <文件列表>
cd client && node scripts/check-i18n.mjs
```

基点用 `git worktree add --detach <草稿目录> <基点>` 开一份，在里面 `bun run install:deps`（不要软链主检出的 `node_modules`），跑完 `git worktree remove --force`。

`check:i18n` 只比五种语言的 key 是否一致，**查不出「代码引用了、五种语言都没有」的 key**。接入后对改到的源码再扫一遍 `t('…')` 字面量和 `` t(`前缀.${x}`) `` 的前缀是否在 `zh-CN/common.json` 里（11-06 那轮漏了定时任务周期描述、本地库错误页等十几处，界面直接显示 key）。

### 7. 独立复核、并回和环境验收

按[上游接入独立复核](上游接入独立复核.md)逐条对照 Cindy 的上游行为和整合后的 Kwork 实现。复核时重点检查本批涉及的这些细节。

- 上游本地会话行为在 AWB 会话及 SSH 项目的对应入口是否生效。共用逻辑核对 Solo / Team，按涉及的分支核对 Claude Code / Codex。确认隐藏入口和产品模式的门禁仍符合 Kwork 的约定。
- 冲突处理和路径映射是否漏掉了前置依赖、调用点、协议字段、旧数据迁移、译文或原本随 PR 落地的边界处理。对照上游实现和测试确认这些细节在产品里可达。
- 涉及 UI 时按[界面复核要求](上游接入独立复核.md#涉及界面时复核-ui)对照布局、控件位置和交互细节。核对共用界面在 Solo / Team 中的实际呈现。

复核通过后按[任务 worktree 流程](../../AGENTS.md#任务走-worktree)并回、推送。需要端到端验收时，按根 `AGENTS.md` 的约定在 227 部署 lab 和同提交的客户端，通过实际入口验证本批行为并记录结果。

### 8. 更新基线记录

通过本批复核和适用验收后，更新顶部「当前基线」表和 README「底座版本」节，在「接入历史」追加本批复核和验收记录。「已接入进度」填写验证过的范围。保留原 fork 点和清单里仍待处理的条目。

只读参照 `.cindy-upstream/latest` 跟进到新 tag：在该 worktree 里 `git checkout <新 tag>`，再改 `AGENTS.md`「查 Cindy 原版」表里的版本号。要看中间版本就 `git worktree add --detach .cindy-upstream/<tag> <tag>`，看完 `git worktree remove`。

## 已知的坑

1. **cherry-pick 会漏依赖**：上游一个「小修复」可能连带改了 `maker-core` 的事件形状或包协议，只合桌面层不合协议层会编译过、运行炸。挑之前用 `git show --stat` 看提交涉及哪些包，跨包的组一起合。
2. **`client/` 无共同祖先**：永远不要用普通 cherry-pick 或整仓 merge；只用 `-X subtree=client` 的 cherry-pick。
3. **上游提交未必自包含**：避开 `WIP:` 等半成品；有疑问先看 `git show`。
4. **GitHub 链路不稳**：拉取失败就重试（`git fetch upstream main --filter=blob:none` 可重复执行）；不要改成本地硬编码。
5. **`cross-env` 依赖链**：若桌面 typecheck 报 `'cross-env' 不是内部或外部命令`，说明 node_modules 链接丢了，先 `bun run install:deps`（需先杀掉 electron 进程再装，否则 EPERM）。
6. **桌面重启**：合完必须按 AGENTS.md 清 Vite 缓存并完整重启，只热更新不够。
7. **`git apply --check` 一律假报失败**：无共同祖先，它不做三方合并。判干净度只能用三方合并口径：`git merge-file --diff3 <本仓版本> <上游 base 版本> <上游新版本>`，三份都先用 `git show` 写成临时文件，merge commit 用 `<sha>^1` 当 base。不要用 `<(git show …)` 进程替换：在开发工作区的 shell 里它会静默什么都不合、退出码仍是 0，合出来的文件和原来一样。
8. **零冲突 ≠ 能用**：上游改动可能落在 AWB 已藏的入口、被 `process.platform` 挡掉、或只被 Pi 调用，打进来是死代码。已藏入口和缺失子系统由 `scripts/upstream_gate.py` 机械拦下；`process.platform` 和「只被 Pi 调用」这两类脚本看不出来，仍要人工确认这段代码在产品模式下真的会执行。桌面发行覆盖 `win32-x64`、`linux-x64` 和 `darwin-arm64`。涉及平台分支的改动，按实际打包配置和产品入口确认对应平台可达。
9. **drizzle 迁移编号**：本仓与上游的迁移号各自增长、同号不同内容（本仓 journal 当前到 `0109`）。直接接会让 `schema_version` 跳号，把我们自己的迁移永久跳过。**任何带 migration 的提交都要重编号。**
10. **上游测试会带进我们没有的能力**：解冲突时若「我们侧为空、上游侧有内容」就整块取 theirs，很容易把上游独有特性的用例一起带进来（实测带进 8 个依赖 `requestGracefulStop` 的用例、6 个依赖计数器型 `pendingTaskWake` 的用例）。合完先看这个提交**自己**改了哪些用例：`git show <sha> -- <测试文件> | grep '^+.*it('`。
11. **`client/apps/mobile`**：本仓没有移动端。上游提交里的移动端文件一律丢弃，别让 cherry-pick 凭空造出这个目录。
12. **git-lfs**：`client/.gitattributes` 用 LFS 跟踪 `native/sqlite-vec/**/*.dll` 和 `*.pen`。远端工作区的 git-lfs 装在 `~/.local/bin/git-lfs`；没装时 push 会被 pre-push hook 拦下。
13. **远程门禁不等于死代码**：上游新代码里的 `remoteHostId` / `isRemoteSession` 判断多半是给 SSH 远程主机加的，AWB 会话恒带 remoteHostId 会被误挡。判「AWB 不可达」要指到本仓自己的短路点（如 `title-one-shot.ts` 的 `awbOneShotResult`、`remote-claude-route.ts`）；上游门禁改成 `isAwbBackedSession` 后接。
14. **判可接前先核代码是否已在本仓**：2026-09-07 Codex 按文件追平带进了大量 8 月的 Codex 提交，提交记录里查不到。取非测试文件 `+` 行片段在本仓 `git grep -F`，已在的判「已包含」。按文件追平只换了引擎包里的文件，别处的接线没带，出现过「函数在、没人调用」。
15. **本机代理与本机 Codex 配置够不到 Server 上的引擎进程**：AWB 的 Claude / Codex 进程由 Server 启动；本机 anthropic-compat / codex 代理、桌面给 Codex 的启动参数（远端路径下不生效，见 `codex/index.ts` 约 2930 行注释）、本机 `~/.codex` 配置都不在 AWB 链路上。
16. **清单会漏列条目，提交说明会让没接的看起来已接**：上游 PR 里夹带的前置可能不在清单任何一行（本轮 `e1b742e7a` 按钮定型、`341139fe3` 分段控件、`972288971` DS-7 颜色审计都是接到一半才发现）。接一条前用 `git log -S '<关键符号>'` 找出它真正依赖的上游提交，逐个核在不在本仓、在不在清单。核对「已接」时只认提交标题或末行的「接入 <sha>」且有代码改动；正文里「随 X 一并接入」「接入 X 时误带」这类说明也会被 sha 检索命中（本轮 `96dcfad99` 因此被算成已接，实际没接）。
17. **D 档里藏着通用前置**：判 D 的混合 PR 也会带着 B / C 条目要用的通用钩子（本轮 Codex 上下文预算的 `59bf3eaa8` / `e17d32d7f` / `2fd803a3f`、模型元数据的 `bed1e930e`、DS-2b 的 `c2caa869f`）。B / C 条目查出的前置要回头查 D 档，在的就按「只取通用部分」一起接。
18. **上游改名路径**：上游 `cindy-brain/*` 在本仓是 `kwork-brain/*`，上游 `renderer/plugins/background-tasks/` 在本仓是 `renderer/features/right-sidebar/plugins/background-tasks/`，`cindy_scheduler` 等 MCP 名在本仓是 `kwork_*`。`-X subtree=client` 不认改名，会在旧路径造出新文件。接之前把映射写进子 agent 的 prompt，合完查残留：`git diff --name-only Kwork.. | grep -E 'cindy-brain/|renderer/plugins/'`、`git grep -n "'cindy_" -- client/apps client/packages`。
19. **git rerere 缓存跨 worktree 共享**：本仓开着 `rerere.enabled`，`rr-cache` 在公共 `.git` 里，所有 worktree 共用。以前某次「保留本仓」的解法会被静默套到同一冲突块上，表面零冲突，实际丢了上游改动。cherry-pick 上游时关掉它：`git -c rerere.enabled=false cherry-pick -x -X subtree=client <sha>`。
20. **多线并行时本地迁移由整合统一编号**：各线只用占位编号（如 `0190`）写迁移、不动 `drizzle/meta`；整合时由一个人按上游提交时间统一编号，补 `_journal.json` 与对应的 `<号>_snapshot.json`，跑 `bun run --cwd client/apps/desktop db:check` 确认 schema 与迁移链无差异。上游迁移与本仓同号时 cherry-pick 会出 add/add 冲突（本轮 `0097` 撞号），别把本仓原有的快照删掉。每个迁移都带旧数据迁移（新列可空或带回填脚本）。
21. **加载 sqlite-vec 的本地库用例只能在 Windows 验**：随包只有 `native/sqlite-vec/win32-x64/vec0.dll`，`migrationReplay.test.ts` 等加载它的用例在 Linux 开发工作区必失败（Kwork 主干同样失败），不能拿来判改动好坏。动迁移或本地库后，在用户本机 Windows 检出上跑这些用例。
22. **上游整份替换文件会把「我们从未接入的模块」的 import 带回来**：`#7141`（B 档）的 diff 主体就是整份替换 `localDb/index.ts`，一挑就把它对 `registerCjkSeg`（#3569 / #3872）、`modelDefaultsProfile`（#4034）、`managedDialogueWorkspaceRepair`（本仓自己删的 `b0ddf30732`）、`textClipboard` 的 import 全部带回来——落点闸门当时只看路径、单测跑不到主进程，于是直到起 dev 才发现 `Could not resolve`。`#7382`（B 档）另有一条：`PinnedSection.tsx` 引用 `sessionLampAggregation`，那是更早的前置 PR。处理要求：
   - 挑带整文件替换的条目之前，先 `git show <sha> -- <文件>` 看它是「改几行」还是「整份覆盖」；整份覆盖的要按本仓现状重放，不能 `--theirs`。
   - 出口闸门现在会拦悬空 import（见第 6 步），别跳过。
   - 只接了调用、没接定义时，症状是「类型检查过 / dev 起不来」；改完至少用 `bunx esbuild` 按 electron-vite 的口径 bundle 一次主进程入口。
   - 上游测试也不能整份取：它们常引用本仓没有的导出（`AUTO_REVIEW_DELEGATED_CONTINUATION`、`MAIN_OWNED_SEND_CONTEXT`、`shared/forwardedRequest` 等），会直接把 suite 打成 transform 失败。
23. **上游测试文件整份覆盖后，跑不起来也不会报在你眼前**：vitest 对 import 失败的文件只记一行 `FAIL`，`Tests N passed` 照样好看，只看用例数会误判全绿。看 `Test Files` 那行有没有 failed。11-06 那轮 `runnerQueuedDispatch`、`runnerBackgroundTasks` 被换成上游新版，引用本仓没有的 `botAutonomy`、`codex-custom-provider-route`，整文件没跑过。这类文件按「本仓版本 + 该 PR 真正针对已接入行为的用例」接，不整份取 theirs。
24. **语言包也会被整份覆盖成 CRLF 或上游全集**：11-06 那轮 `zh-CN`、`en` 的 `common.json` 被换成 CRLF，另带进 3500 个本仓用不到的上游 key；合并 Kwork 最新代码时又把 Kwork 自己刚加的文案冲掉。接完 `git ls-files --eol client | grep -v 'w/lf'` 查换行，用接入前后的 key 集合比对查丢失。

## 当前待接清单

分叉点之后 381 个 PR 已全部逐条读过 diff 并分档：

| 档 | 条数 | 状态 |
|---|---|---|
| A 直接接 | 51 | **已接入**（`sync/cindy-a-tier`） |
| B 改写后要 | 67 | **61 条已接入**（`sync/cindy-b-tier`）；6 条判定不接或缺前置，见下 |
| C 以后再说 | 47 | 多数卡在我们没有的上游底座 |
| D 不要 | 214 | Pi / Codex / device-link / 移动端 / IM / 云账号 / 已藏入口 |

B 档里有 7 条**照抄会出事**（清单的 B1 节），其中 `ce4be56b1` 会静默关掉全部会话的
ToolSearch、`17c9604c2` 照抄协议版本号会让 AWB 会话起不来。接 B 档前必读那一节。

B 档没接的 7 条及依据：

| commit | 依据 |
|---|---|
| `1f11bedb1` | 把按会话模型取额度换成写死的 xd/openai/anthropic 候选链，我们三家都没有，auto-review 会退化成永远 `no_candidate`，比现状更差 |
| `3c784a9d3` | placeholder 改走 i18n，与已手工改的 `Hi Kwork!` 正面冲突；真要改得另起一条本仓改造 |
| `9bd7e637c` / `3422f38e4` | 缺上游底座：本仓 `pendingTaskWake` 是布尔（上游是计数器）、`session.ts` 没有 turnControl 子系统。同类症状已由 `WAKE_BRIDGE_RECONCILE_MS` 覆盖 |
| `42c49df72` | 辅助模型单独配置要求会话外一次性推理，cc-mgr 协议只有 `query/start` / `query/send`。前置见清单 B7 那一行 |
| `5e7efcec7` → `3f772bece` → `917a5fc56` | 上游窗口重写不接：右侧栏窗口这条线与上游结构性分叉。拆独立窗口本仓从 `6f5c12985` 起就有，这三条不是新增功能而是把上游重写覆盖上来：105 个已存在文件被改写 +5683/-2015，真实新增只有 189 行（两个 registry 的崩溃隔离、TabBodyErrorBoundary、ChromeIconButton）。代价是拆出去的窗口被换成上游的最小权限 preload（主 preload 815 个 IPC channel 只放行 133 个），本仓面板一调就 undefined，实机表现为「面板加载失败」。2026-08-29 接入后整批回滚（`d2ce9857f`）。真实新增部分 2026-10-08 已摘入（崩溃隔离、面板错误边界、ChromeIconButton、合回时交接草稿页签），拆出的窗口继续用本仓主 preload；图标按钮提示已按本仓结构手工补齐真正缺失的两处 |

另有 `69d417d21`（右侧栏浏览器钉会话）接入后又整条撤回：subtree cherry-pick 把
`right-sidebar-window/controller.ts`、`MainLayout.tsx` 等五个文件合成了空文件，按三方
合并重建时 controller 12 处真冲突，不值得为一个体验改进啃下来。同一条线上的
`5e7efcec7` / `3f772bece` / `917a5fc56` 只摘真实新增部分，理由见上表。

**subtree cherry-pick 会把大文件整份合空**（本轮踩到三次：`preload.ts`、
`rehypeStreamWordFade.ts`、`right-sidebar-window/*`）。每接完一条都要 `git diff --stat`
扫一眼，凡是「N 行全删」的文件都得用 `git merge-file` 三方重建。

**「只搬调用、没搬定义」是本轮最高频的漏接**，而且单包 typecheck 和单测都拦不住
（renderer 不在 `maker-core` 的 tsconfig 里），只有 desktop 全量 typecheck 能拦下，
不跑就要到起 dev 客户端才炸。本轮踩到五次：`resolved-app-theme.ts`、`window-theme-mode-store.ts`、
`sessionSwitchCommands.ts` 三个模块整份没带进来，`DIALOGUE_FILTER_KEY` 常量没带，
`AgentIslandService.notifySessionActivityConsumer` 方法体没带。

接完一批、起客户端之前，先跑这两个静态扫描：

1. **相对 import 是否都解析得到** —— 遍历 `git diff --name-only <基线>..HEAD` 的每个
   `.ts/.tsx`，把 `from './x'` 解析成路径，检查 `.ts/.tsx/.js/.json/index.*` 是否存在。
2. **`this.foo()` 是否有定义** —— 同一批文件里，被调用的方法名减去本文件的方法定义、
   字段声明和构造器参数属性；剩下的逐个确认是不是继承自基类（`BaseAgent` 之类），
   不是就是漏搬。

另一条同源的：**上游改了 props / 函数签名时，调用方必须一起改**。本轮出过三次
「一边换了新 API、另一边还在传旧参数」，功能等于没接（`composerStackTopOffset` →
`bottomCenterClearanceOffset`、`morph-popover` 的 `restoreFocusTarget` 只声明没解构、
`sidebarRightStatus` 的投影重构）。子 agent 为避让他人跳过某个文件时，尤其要复查。
