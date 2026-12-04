# 0043. 数字员工接聊天工具，照搬 Multica 的渠道引擎

日期：2026-11-09

## 状态

已采纳（用户 2026-11-09：先把 Multica 的 IM 适配器整个抄过来，钉钉和泛微先搭壳子，界面也要有；2026-11-10：钉钉和泛微开始接入，适配器完全照着 Multica 抄）。取代建设清单里「飞书等聊天工具集成先不介入」。

## 背景

团队想在钉钉、泛微 E10 里直接找数字员工：私聊、在群里 @、用 `/issue` 建任务。Multica 已有一套和平台无关的渠道引擎（`server/internal/integrations/channel` + `channel/engine`），飞书、Slack、钉钉、企微、Telegram 都挂在上面；`workspaces/multica` 的 `task/weaver` 分支又在它上面接通了泛微 E10（回调 + E10 二开桥接插件，Kwork 的协议见[泛微桥接与排查](../guides/泛微桥接与排查.md)）。

## 决定

- 引擎照 Multica 的行为用 Python 重写在控制面（`awb_cp/team/channel_engine.py`），对外接口在 `awb_cp/team/channels.py`。入站流水线、`/issue` `/new` `/clear` `/help`、账号绑定、群里只认 @、群会话归连接机器人的人、调用权限只看发消息的人，都照 Multica。
- 对到 Kwork：工作区 → 团队空间，智能体 → 数字员工，Chat → Team 对话，issue → Team 任务（`origin_type = channel`），派运行 → `runs.enqueue(kind="chat")`，`/clear` → 这一轮运行 `force_fresh_session`。
- 和 Multica 不一样的地方：
  - 控制面是单进程，不要 Multica 的跨副本连接租约和 Redis 中继。
  - 附件照 Multica 在身份、成员、调用权限都过了、真要用时才取（`InboundMessage.media_loader`），取回来直接存成对话附件，不走 Multica 的对象意图台账与对账（台账防的是对象存了、库没写成留下的孤儿文件，我们只是 MinIO 里多几个没人引用的文件）。
  - 钉钉和泛微入站图片进入 Team 对话的附件区。当前消息中已下载的图片占位符从正文去掉，引用块中对应位置写「[引用图片]」，泛微近期群聊的标记用附件 id 对应图片。当前消息里的非图片文件按位置显示为链接，已在正文显示的文件不重复列为卡片。用户消息里的图片缩略图在文字气泡上方，点开可预览。
  - 任务编号照 Multica 写成链接，Kwork 没有网页版，链接是打开桌面任务详情的深链 `kwork://team/<空间>/issues/<任务>`。
  - 群消息写进对话时在正文前标上发言人（`名字：`），因为 Team 对话的消息没有发送人列。
  - 绑定页由控制面自己出（`/team/channel-bind`，用 Kwork 账号或域账号登录），Kwork 没有网页版；链接地址用管理端的「对外访问地址」。
  - 回复文案是中文，不按发送人语言切换：取 multica fork 泛微适配器里 Multica 自己那份中文，钉钉和泛微共用（智能体 → 数字员工、工作区 → 团队空间）。被丢掉的消息只有 `/issue` 回拒绝，普通消息不出声。
  - 凭证不加密、开关在管理端（见下一条）。
  - 适配器给的引用消息、群里最近的聊天放在 `InboundMessage.context`，写进对话时排在用户原话前面（`名字：` 前缀贴在原话上）。`/new` `/clear` `/issue` `/help` 都按用户原话识别。用户选中的引用标 `has_selected_context`，光发 `/clear`、`/new` 也算带了输入。
  - 平台特有的环节挂在引擎钩子上：`HOOKS`（进对话前、消息写进对话后，钉钉记群用）、适配器的可选方法 `on_ingested` / `on_settled`（钉钉表情回执，挂在投递记录上，一条消息一轮运行，不用 Multica 按批次的回执台账）、`VALIDATORS`（连接时校验凭证）。
  - 连接状态由适配器在真正连上时调 `ready()` 报告，不是一进 `connect` 就算已连接。
- 开关在管理端「平台设置 → 聊天工具渠道」，钉钉、泛微各一个（`platform_settings` 的 `team.channels`），默认全关；打开前要先填「对外访问地址」（绑定链接用它）。`GET /team/v1/channels/config` 只列打开了的平台，一个都没开时 `enabled: false`，桌面藏起「集成」页签和「消息渠道」页。关掉某个平台：不能新连，已有连接不列出、消息不处理，重新打开照旧。
- 机器人凭证（钉钉 AppSecret、泛微 Token 和回调密钥）照 GitLab 令牌、LDAP 绑定密码的口径直接存库（`secrets_json`），接口只回不保密的配置，不用 Multica 那样的 `MULTICA_<平台>_SECRET_KEY` 加密密钥（用户 2026-11-10：放在环境变量里不合适，改成管理端配置）。
- 钉钉（`awb_cp/team/channel_dingtalk.py`，照 Multica `integrations/dingtalk` 逐个文件搬，用例照它的 `*_test.go` 移植成 `server/tests/test_team_channel_dingtalk*.py`）：企业内部应用机器人的 Stream 模式，控制面拿 AppKey / AppSecret 主动连钉钉的 WebSocket 收消息（只要控制面能出网到 `api.dingtalk.com`），消息按会话排队、最多 8 路并行，连接停掉时排着的跑完再关；连接时当场换一次令牌校验凭证；文字、图片、富文本、引用（含引用卡片）照它翻译，群里按机器人在群里的名字精确去掉 @（查名字要 `qyapi_chat_manage` 权限，缺了记下原因，界面提示怎么开）；图片一条最多 4 张、每张 10 MB，只认公网地址并直连解析出的 IP；回复是 Markdown，按 15000 字节预算切分、代码块切开会补齐，群里先引用提问原话；收到消息贴「收到」表情，跑完撤掉，完成的回复发回去后贴「Done」；记下机器人所在、有人 @ 过它的群（`team_channel_group_presence`），员工详情和设置「消息渠道」里列「近期钉群」，超过 90 天没活跃的折叠，团队空间 owner / admin 能「忘记」。和 Multica 一样，机器人编码就是 AppKey；一条收到的消息最多处理 120 秒，网络调用的超时不超过剩下的时间（Python 取消不了线程，写库那几步不受这个限制）。
- 泛微 E10（`awb_cp/team/channel_weaver.py`，照 `task/weaver` 的 `integrations/weaver`）：E10 机器人的自定义回调直接 POST `/team/hooks/weaver/callback`，请求头 `secret`（回调密钥）和每个启用中的泛微连接逐个恒定时间比对认出连接，第一条回调来时记下机器人 id 和名字；机器人按 Token 指纹去重（`app_id = token:<sha256 前 24 位>`），回调密钥在启用中的泛微连接里也不能重复。控制面够不到 E10，发消息和文件、读引用消息和群聊记录、下载附件、查群名都经 E10 里的桥接插件（`deploy/weaver-bridge/secondev-kwork-bridge`，由 multica 的 `MulticaBridge` 改包名、配置键 `kwork.bridge.*` 和接口路径而来）长轮询 `/team/hooks/weaver/bridge/poll` 取指令、`/results` 回结果。插件用管理端的「泛微桥接令牌」认证，整个平台一个插件；指令放在进程内存里，控制面单进程才成立。照 fork 补齐的：
  - 群里 @ 它时带上最近 10 条聊天，其中最多 5 张图连同引用消息里的图片、文件一起带给数字员工（身份、成员、调用权限都过了才经插件下载）。
  - 回复里数字员工 `attachment_upload` 的文件，文字发完后经插件上传，作为图片消息（PNG / GIF / JPEG 认得出宽高时）或文件消息发进会话；单个 20 MB、一条回复 5 分钟内发完，同时最多 2 条回复在发文件，满了或有文件没发出去就在会话里提醒一次。
  - 渠道里 `/issue` 建的任务记下来源会话（`team_channel_issue_origins`），每跑完一次把这次运行最后一条评论（超过 3000 字截断）和评论的文件发回去，失败发「执行失败」，没留评论不出声；群里 @ 发起人。引擎里这一步对所有平台通用，只有适配器声明 `issue_results` 的平台才记来源、才发。
  - 运行结果按先后发：插件离线时压着等它回来，压了超过 30 分钟的对话回复换成每个会话一条提醒，任务结果直接丢；绑定链接、建任务确认这类即时回执离线就发不出去（照 fork 的 Replier）。
  - 数字员工在泛微群里的对话用 `chat_history` 实时读整个群（含没 @ 它的消息，从最近 300 条里按消息 id 往前翻），以最近一个在这个群里叫过它的人的身份读；单聊和钉钉读 Kwork 存下的对话。
  - 员工详情和设置「消息渠道」的泛微连接下列出机器人聊过的群（群名经插件查一次后缓存在进程里）。
  压着的回复（满 200 条丢最旧的）、群名缓存和 fork 一样都在进程内存里，控制面重启就没了。
- `/new`、`/clear` 照 Multica 开一段新的上下文：会话绑定记下开始的时间和那条平台消息（`context_since`、`context_start_message_id`），数字员工的 `chat_history` 只给这之后的用户消息和回答它们的那几轮回复，泛微群从那条消息往后读；桌面里看对话不受影响。
- 已绑定且有调用权限的成员私聊发送 `/help`，或在群里 @ 机器人发送该命令，控制面直接回命令用法。会话路由、上下文和运行保持原状态。
- 数字员工的对话提示词照 Multica `buildChatPrompt` 带渠道感知：受众是群还是单聊、身处哪个聊天工具（不要去任务和评论里找这段对话）、怎么翻聊天记录、只回最终结果不汇报中间步骤，以及这个平台能不能收文件（适配器有 `send_files` 的才说能发）。和 Multica 一样，钉钉的回复不带文件（Multica 只有飞书发文件），提示词里照实告诉数字员工只能用文字描述。
- lab 另有一个测试渠道（环境变量 `AWB_CHANNEL_TEST=1`，只在 lab 打开，不受管理端开关控制），用 HTTP 塞入站消息、读发出去的消息，验收用例靠它走完整条链路。

## 后果

- 接一个新平台只要写它的适配器（`connect` 收消息、`send` 发消息）登记进 `FACTORIES`，引擎、表、界面都不用动。
- E10 要能访问到控制面（回调和插件长轮询都是 E10 主动访问），lab 所在网段 E10 测试环境访问不到，真机联调前要先打通网络；lab 上由验收用例扮演 E10 和插件（W-1161 ~ W-1164）。
- 钉钉的真收发要一个真的企业内部应用和控制面出网，lab 不写端到端，靠 `server/tests/test_team_channel_adapters.py`。
- 桥接插件要用 E10 二开 SDK 编译，仓库里只放源码，没法在开发工作区编译验证。
