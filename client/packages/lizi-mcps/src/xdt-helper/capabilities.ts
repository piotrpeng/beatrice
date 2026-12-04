/**
 * xdt-helper/capabilities.ts
 * ---------------------------------------------------------------------------
 * Kwork 用户视角能力清单的"单一事实源"。
 *
 * 编辑规则:
 *  - one-liner 给模型用,要让模型一眼判断要不要拉 detail。控制在 ~50 字。
 *  - detail 是模型回答用户时的事实素材,不是写给用户读的。3-6 句,讲清:能做什么、
 *    用户怎么触达、当前限制(如有)。模型自己组织语言转述。
 *  - 半成品 / 未启用功能不要进这个清单(用户问的是"现在能做什么")。
 *  - 只写 Kwork 产品模式下用户真能看见的功能。被产品模式藏掉的入口(清单见仓库根
 *    docs/guides/AWB-隐藏清单.md)一律不进这里,否则模型会向用户
 *    推销根本点不开的东西。
 *  - 新增 bucket 时 key 用英文短 slug,与 router 路径 / IPC channel 名近似但不强绑定。
 *
 * Bucket 分类原则:
 *  - "用户产品功能" 一类一个 bucket(ai-chat / session-management / scheduler 等)
 *  - Kwork 特有的运行形态(工作区在 Server、桌面能力透传、operator 隔离)各自独立
 *    bucket —— 这几条最容易被模型按上游常识猜错,值得单列让它一眼能查到。
 */
// Modified by the Kwork project.

import { RICH_ANSWER_GUIDE } from '@cindy/maker-shared/rich-answer-guide';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

export interface CapabilityEntry {
  key: string;
  title: string;
  oneLiner: string;
  detail: string;
}

export const CAPABILITIES: readonly CapabilityEntry[] = [
  {
    key: 'solo-task-inbox',
    title: 'Solo 会话收件箱',
    oneLiner: '在 Solo 侧栏按待处理、进行中、稍后处理、已归档查看自己的会话。',
    detail: '在 Solo 点击侧栏顶行右侧的清单图标，在任务列表与收件箱之间切换。收件箱保留置顶，并按待处理、进行中、稍后处理和已处理分组。可在会话行内完成、稍后处理，或在已处理中恢复。稍后处理保存在当前桌面的账号内。对会话发送新消息会提前取回。',
  },
  {
    key: 'node-usage',
    title: '节点组长用量报表',
    oneLiner: '管理员指定的节点组长可查看本节点历史用量及成员当前额度窗口。',
    detail: '设置 → 用量历史 → 本节点。组长由管理端节点详情指定，只读本节点；取消或迁出后失效。概览、热力图、每日 Token 和按模型面板与我的用量一致；按成员表为只读汇总，显示头像、历史 Token、节点占比及本档 5 小时剩余额度。额度按管理员统一时间表重置（通常每档5小时、每日末档4小时），Claude Code 和 Codex 共用个人额度。工具历史数据包含本节点按日、引擎和模型汇总。对话中用 kwork_team 的 user 分类工具 node_usage_get；只限真人会话，数字员工不能继承所有者的组长权限，不提供调额、重置额度、对话内容或文件访问。',
  },
  {
    key: 'custom-mcp',
    title: '自定义外部 MCP 工具',
    oneLiner: '在设置或对话里管理外部 MCP，支持 HTTP、本机命令，以及仅 Claude 可用的 SSE。',
    detail: [
      '设置 → 工具 → 外部工具中添加；也可通过 kwork_mcp 的 list_custom_mcp / add_custom_mcp / update_custom_mcp / remove_custom_mcp 管理。',
      '配置跟随本机账号，个人 AWB 与 SSH 项目均可用；数字员工使用各自配置或团队空间分配的 MCP，不继承个人外部工具。',
      '本机命令型 MCP 可以在个人会话中显示交互卡片。应用主动保存的草稿和筛选状态在重新打开同一张卡片时恢复。应用通过 cindy/composer-attachment 提供的文件可用卡片按钮、键盘或拖拽添加到当前会话输入框，由用户决定何时发送。',
      'HTTP 从 Server 直连，stdio 在用户本机执行；SSE 仅 Claude 可用，Codex 需使用服务提供的 Streamable HTTP 端点。',
      '保存后新建或重启会话使用新配置；codexMcpRefreshed=false 表示刷新已排队，当前任务结束后自动生效。',
    ].join('\n'),
  },
  {
    key: 'personal-usage-history', title: '个人用量历史',
    oneLiner: '个人历史跨节点连续展示；平台额度按管理员统一时刻重置，与上游订阅独立。',
    detail: '用 kwork_helper 的 get_usage_history({days: 280}) 查询当前登录者本人跨节点历史，不接受其他账号。每天按引擎、模型汇总，最长 280 天。用 get_usage_task_ranking({start_date, end_date}) 查所选日期的跨节点前 8 个任务，明细覆盖近 30 天；源账号清理后保留的历史也参与统计。同一会话跨节点合并，不复制记账。errors 非空表示部分历史暂不可用，必须明确告知用户并可重试。个人会话底栏「本任务」和侧栏任务信息的「Token」也读取同一账本，显示最近 30 天已入账的 Token。该历史不等于 Kwork 单档额度。额度窗口由管理员在额度管理中统一配置每日起始时间和时区，默认北京时间 09:00，依次 09–14、14–19、19–00、00–05、05–09，最后一档四小时但额度相同；所有用户到点重置，各自上限独立，Solo / Team、Claude / Codex、AWB / SSH 共用；上游订阅余量按上游时间重置。Claude 额度卡优先显示官方套餐名（如 Ultra），Codex 显示 Pro、Pro (More) 或 Pro (Max) 等档位。侧栏「额度」和会话底栏共用个人额度，回合结束和本档重置时同步。用量历史可在 Team 和 Solo 的个人设置中打开。Windows 设置为收起到托盘后，鼠标悬停在系统托盘的 Kwork 图标上可查看个人额度、节点共享订阅额度、未读、进行中、今日用量及近 30 天用量，点额度柱可在浮窗内查看该来源的环形额度、额度窗口、重置时间与可用的订阅或 Token 明细；点齿轮可调整额度来源的显隐和顺序、隐藏任务标题、设置低额度提示和用量统计时段，左键点托盘图标打开主窗口，点「用量历史」打开个人设置。活跃热力图会按已有历史和窗口宽度调整格子和行数。',
  },
  {
    key: 'rich-answers',
    title: '流式正文与可组合组件',
    oneLiner: '模型可在回答里组合图文、图表与交互控件，边写边渲染、增量更新；按需查询组件协议，不要求另存 HTML。',
    detail: RICH_ANSWER_GUIDE,
  },
  {
    key: 'about-cindy',
    title: `${BRAND_NAME} 自身信息(产品身份 / 运行形态)`,
    oneLiner: `${BRAND_NAME} 是什么、agent 跑在哪、模型从哪来、版本号怎么查。问"你是谁"先查这条。`,
    detail: [
      `【是什么】${BRAND_NAME} 是一个团队内部使用的 AI 工作台, 以桌面客户端形态交付, 后端是团队自建的 ${BRAND_NAME} Server。对用户一律自称 ${BRAND_NAME}: 桌面客户端基于开源项目 Cindy 的 fork 开发, 所以代码路径、包名和部分工具名里会出现 cindy 字样, 那只是上游与工程标识, 不是产品名, 更不要据此把自己说成 Cindy 或对外给 Cindy 的官网 / 仓库 / 定价链接。`,
      `【身份归本条, 执行位置不归】问"你是谁 / 你是什么"以本条为准, 不要用训练数据猜, 也不要凭工作目录路径或工具名反推。${BRAND_NAME} 只是编排方(管会话、工具、上下文与 memory; 底层 harness 是 Claude Code 或 Codex, 见 agent-switching), 不代表代码在哪执行: ${BRAND_NAME} 项目的文件与 agent 进程都在 Server 上, 桌面客户端只是界面。问"你跑在哪 / 文件在哪台机器"时查 awb-workspace bucket, 拿不准就说明, 不要断言。`,
      `【源码范围】用户的对话工作区不等于 ${BRAND_NAME} 自身源码。要读改 ${BRAND_NAME} 源码得由用户明确给出仓库路径, 不要假设固定路径, 更不要因为工作目录里出现品牌名就断定当前目录是源码仓库。`,
      `【版本号不要猜】本条不含版本号, 客户端版本在"设置 → 关于"里看。用 submit_feedback 提反馈时客户端版本 / OS / 界面语言由系统自动附加, 不用 agent 填。`,
      `【模型怎么来】模型由 ${BRAND_NAME} Server 统一供给(详见 model-effort-switching), 用户不需要也不能在客户端里配供应商或填 API key; 问"怎么接模型 / 要不要自己买 key"按这条答。`,
    ].join(' '),
  },
  {
    key: 'ai-chat',
    title: 'AI 对话',
    oneLiner: '与 Claude Code / Codex agent 实时对话,支持代码执行、工具调用、图片与文件输入。',
    detail: [
      `${BRAND_NAME} 的核心入口, 两套 agent 在同一个对话界面里用:基于 Claude Agent SDK 接入 Claude Code, 基于自建 AppServer 桥接入 Codex。两者的 agent 进程都由 ${BRAND_NAME} Server 托管(Claude 走 cc-mgr, Codex 走 per-operator 的 codex app-server daemon), 桌面端只负责界面与交互。`,
      '消息支持文本 / 图片 / 文件三种输入。Markdown 渲染、代码高亮、表格、流式输出齐全,长会话用 render-window 优化避免卡顿。工作区文件链接支持 :行号 定位，Markdown 文件也支持 #章节锚点。',
      '聊天里打开工作区文件夹，会在文件浏览器中显示该目录。可切换列表和缩略图、筛选当前文件夹，并在同一页签预览 HTML 或视频。',
      '选中聊天里自己已发送的文字，可用浮条按钮把它引用到当前任务或对话的输入框。',
      'Solo 在宽窗口底栏点「问 Kwork」可打开浮窗新建会话。窄窗口使用右下角的圆形对话按钮。Solo 浮窗标题可切换历史对话，支持选择模型和权限，也可查看会话用量。宽窗口支持展开、还原与拖动边缘调整大小。',
      'Solo 的设置 → 通用 → 消息输入可选择运行中的默认发送方式：「等本轮结束」或「现在插话」。运行时通过发送按钮的菜单查看快捷键、为本条选择方式或对调默认方式。',
      '在设置 → 外观可以切换标准或宽版布局，调整聊天栏宽度并恢复默认。点击回复的 token 数可查看已有记录的生成轨迹，包含请求分段和可用的思考耗时。',
      'Solo 排队消息在聊天末尾以气泡显示正文与附件。按已有队列规则可以编辑、取消、排序或转为插话。',
      '会话元数据与消息持久化在桌面本地 SQLite,可全文搜索历史消息;代码与工作区文件在 Server 上,不在本地。',
    ].join(' '),
  },
  {
    key: 'agent-switching',
    title: 'Agent 引擎',
    oneLiner: '两种引擎:Claude Code 与 Codex。新建对话时选,同一会话内也能切。',
    detail: [
      '新建对话、自动化任务、Worker 创建这几个入口都能选 Claude Code 或 Codex;已经开着的会话也能在输入框上方切引擎,历史上下文保留，图片和文件会保留可回查的引用。',
      '两种引擎的权限档不一样, 不要混着说:Claude 是 ask / acceptEdits / auto / bypassPermissions, Codex 是它自己那套审批与沙箱档位。可选模型也各自独立, 都由 Server 按引擎下发, 用户不需要配供应商或填 key。',
      '桌面 Claude Code 会话短时断线会接回原轮次。发送回包丢失后，已确认送达的输入继续等原答复，无需另发「继续」。',
      '桌面 Codex 会话运行中断线时会自动核对并接回原任务。若提示无法确认状态，点「重新连接」；恢复前无需再发送「继续」。',
      '用户问"能不能换个引擎"时如实说两种都有、怎么切;问"换个模型档位或推理强度"是另一件事, 查 model-effort-switching。',
    ].join(' '),
  },
  {
    key: 'session-handoff',
    title: 'Session Handoff(把消息派给已有任务)',
    oneLiner: 'skill 可读当前 sessionId,并把消息 handoff 到一个既有 session,适合把同一业务对象的二次处理路由回原上下文。',
    detail: [
      `【是什么】get_current_session_id(kwork_helper 自省类)+ send_to_session(kwork_helper handoff 类, 走 call_tool)配合使用。前者返回当前 ${BRAND_NAME} session 的 business id / agent_kind / working_dir, 后者把一条控制层消息投递到指定 session;目标不在内存时会自动 resume, 投递成功即返回。`,
      '【典型场景】自动化 skill 首次处理某个外部业务对象(issue / pr / 任意自定义 key)时, 先调 get_current_session_id 拿 session_id 并把它和外部 key 做持久化绑定;后续二次处理同一对象时, 调 send_to_session 把增量信息 handoff 回那个 session, 保留原始上下文、决策链和历史工具调用。',
      '【skill 端伪代码】first_seen -> sid = get_current_session_id(); store(key, sid.session_id); later -> sid = load(key); if sid then send_to_session({ target_session_id: sid, message: "...增量..." }) else fallback normal flow。',
      '【硬规则】send_to_session 要发给已有任务时 target_session_id 必传;不知道 id 先用 history 类目的 list_sessions 查。完全省略该参数不会报错,而是 create:静默新建一个专属任务、把消息当首条输入并立刻跑一轮,返回 wake_kind=created 和 note。只有明确要为业务对象新建专属任务时才省略;拿到 created 不等于已投给既有任务。',
      '【失败码】NOT_FOUND / DELETED 通常表示绑定失效,skill 应清掉绑定并回退; ARCHIVED 表示 session 已归档,skill 自己决定是否回退或等待未来的 unarchive 能力; 传了 id 但目标不存在只会返 NOT_FOUND,绝不自动新建。jump 撞上目标正在跑 turn 时不再返 BUSY,而是入队并成功返回 wake_kind=queued(可用 update/cancel_session_queued_message 管理);BUSY 仅是 create 模式的罕见兜底。',
      '【边界】它不是普通聊天入口,而是 session 间 handoff 的控制层能力;不会自动关闭当前 dispatcher session,也不会替 skill 管理绑定键的存储语义。',
    ].join(' '),
  },
  {
    key: 'collab-mode',
    title: '协同模式(Lead + Worker 双 session 编排)',
    oneLiner: 'Lead session 旁起一个独立完整的 Worker session, Lead 通过 worker_* MCP 工具向 Worker 派活, agent 可自行开/关。',
    detail: [
      `【是什么】${BRAND_NAME} 业务层在用户的 Lead session 旁边独立创建一个完整的 Worker session(独立 agent 进程、独立对话历史、独立工具集), Lead 通过 worker_* MCP 工具向 Worker 派任务。UI 上以 split-pane 双栏呈现。`,
      '【怎么开】用户表达"用 worker / 协同模式 / 独立 agent / 派一个 agent 帮我 X"等意图时, Lead 调 start_team 工具创建 team, 再调 create_worker 工具添加 worker。worker 创建后可通过 send_to_worker 派活, 通过 list_workers 查看所有 worker, 通过 switch_focus 切换 focused worker。',
      '【怎么关】用户表达"够了 / 关掉 worker / 不要协同了"时, Lead 调 end_team 结束整个 team(归档所有 worker), 或调 archive_worker 归档单个 worker。Lead 自身保留可继续单 session 对话。',
      '【硬边界】Worker session 不能再开 team(嵌套禁止, 返 WORKER_CANNOT_NEST);Claude Code / Codex 的 Kwork 项目与 SSH 项目会话都可以作为 Lead 调 start_team,也都可以作为 Worker;Worker 不能结束自己所在 team(返 WORKER_CANNOT_DISABLE)。',
      '【旧回报】Worker 失败后重派或归档，会收起 Lead 还没收到的原失败通知。派活回执带回被撤下的说明。',
      '在 Solo 的 Orca Lead 侧栏打开待回答任务时，若只有一个 Worker 提问且 Lead 没有待回答问题，会打开对应 Worker。按角色或标签派单仍查实时成员名单。',
      '【工具归属】18 个 team 工具(start_team / create_worker / create_workers / send_to_worker / interrupt_worker / get_worker_queue_status / update_queued_message / cancel_queued_message / merge_queued_messages / steer_queued_message / move_queued_message / list_workers / switch_focus / idle_worker / end_team / archive_worker / update_worker / list_available_models)在独立的 kwork_orca server 直接顶层注册, 对应"协同模式"可关开关(设置 → 工具)。通用 session handoff 原语 send_to_session 在 kwork_helper 的 handoff 类目下(走 call_tool, 常开, 供 skill 路由用)。',
      `【与 Claude Code Task tool / Codex subagent 的区别】Task / subagent 是 agent 框架内的子任务派发机制(子 agent 跑在同一进程内、有限工具集、生命周期短、对话历史归属父 turn);${BRAND_NAME} 协同模式是业务层的 session 级编排(Lead/Worker 都是完整独立的 ${BRAND_NAME} session, 独立进程、UI 栏位、完整工具、独立对话历史, 长生命周期)。两者不互斥, Worker 内部仍可用 Task/subagent 派子任务。`,
      '【手动入口】输入框「+」菜单里的「协同模式」项;用户也能在这里手动开/关,与本工具走同一份业务代码。',
    ].join(' '),
  },
  {
    key: 'session-control',
    title: '任务控制面(队列 / 插话 / 停止 / 运行探针)',
    oneLiner:
      'agent 可观察客户端里任意会话的队列与运行状态，并控制自己投递的队列消息、same-turn 插话或请求优雅停止。',
    detail: [
      '【入口】kwork_helper 的 history 类 list_sessions / list_session_queue 提供 queuedCount、队列位置、来源、入队时间、正文摘要与 consuming 状态；control 类提供 update_session_queued_message、cancel_session_queued_message、steer_session_queued_message、move_session_queued_message、steer_session、stop_session_turn、get_session_runtime。',
      '【队列所有权】只能修改或撤回当前调用 session 自己通过 send_to_session 投递、且尚未进入 consuming 的消息；调度任务、用户或其它 session 的消息都会 fail-closed 拒绝。steer_session_queued_message / move_session_queued_message 把排队消息转为插话或调整顺序,可操作范围另含自己任务队列里由其它任务 / 协同成员发来的机器消息;没插成时消息留在队列并返回 reason。',
      '【插话】steer_session 只对正在运行且支持 same-turn steer 的 session 生效，在 provider 的下一个输入间隙注入当前 turn；若 turn 已结束会明确失败，不会退化成下一 turn。',
      '【停止】stop_session_turn 是请求式优雅停止：当前并行工具全部收尾后才发送 provider 软中断；不关闭 transport、不重建 session、不硬杀进程，超时未确认会返回 unconfirmed。',
      '【探针】get_session_runtime 返回统一 phase、记录状态、标题工作流语义、turn generation、开始时间、最后活动时间、当前动作摘要和停止状态；动作摘要有界且不包含提示词正文、工具参数或凭证。',
      '【桌面启动续跑】用户重启后可在「继续上次中断的任务」中选中多个会话，确认后按原会话记录继续。请让用户在桌面端确认。',
    ].join(' '),
  },
  {
    key: 'session-management',
    title: '任务管理(含查看已归档 / Fork / Rewind / 批量整理)',
    oneLiner: '新建、搜索、置顶、改名、移动、归档 / 取消归档、删除任务,查看已归档任务;从某条消息开新任务(Fork)或回退(Rewind);agent 可批量改名与归档。',
    detail: [
      '会话列表带搜索、按时间和工程目录组织。',
      'Solo 侧栏置顶区的「切换显示样式」菜单可选手动或最近活动排序。卡片标题过长时可悬停读全文。',
      '右键 Solo 聊天里的 HTTPS GitHub PR 或 GitLab MR 链接，选择「添加到任务顶栏」。点徽标可查看、复制链接或移除关联。GitLab 的状态详情需要已在本机 glab 登录对应主机。',
      '当前任务所有关联的 PR 或 MR 都确认合并后，顶栏详情可以手动归档任务。',
      'Solo 项目菜单和会话顶栏的「项目资料」可以保存本账号下的项目显示名和图标。设置 → 通用 → Solo 任务可设默认项目和闲置任务自动归档。默认项目用于空白的新建任务。闲置归档保留原活动时间，任务可从已归档列表恢复。',
      'Solo 的 Claude Code 和 Codex 会话支持手动压缩上下文。输入 /compact 可直接执行，或点击底部可操作的上下文圆环后确认。Codex 需等当前回复结束后执行，命令单独发送。AWB 和 SSH 项目的 Codex 会话切换模型后，可以直接用所选模型压缩。压缩期间可以提交后续消息，消息会在压缩结束后按队列顺序发送。',
      '桌面设置的「任务导入」可导入本机 Claude Code / Codex 会话并继续聊天。导入的 Codex 历史使用执行节点配置的模型供应商续接。有本机改名记录时，候选列表和新导入的任务都会显示最后一次手动设置的标题。',
      'Fork:从历史提问或 AI 回复开新会话。选提问时保留它之前的上文，选回复时保留该回复所在的一轮。在 AWB / SSH 项目里，新会话首次发送时分叉原生对话。',
      'Rewind:在当前会话回到历史点,改写发送内容后重新运行,原分支被替换。',
      'agent 批量整理:control 类工具 rename_sessions(批量改名)、archive_sessions / unarchive_sessions(批量归档/取消归档,把 status 在 active↔archived 间切换)。',
      '归档可逆、不删数据,未发送的草稿与附件随任务保留，经统一权威出口写库并广播 sessions:patched，侧栏即时更新；不能归档当前正在运行的会话。',
      '以上操作都不破坏原数据,可放心试错。',
    ].join(' '),
  },
  {
    key: 'workdir-browser',
    title: '工程文件浏览器',
    oneLiner: 'VSCode 风格文件树 + 搜索 + 预览,浏览的是 Server 上的工作区,不是用户本机磁盘。',
    detail: [
      '个人模式侧栏「全部任务」右侧 + →「新建空白项目」,输入项目名称即可直接在 Server 创建空工作区,无需本机文件夹;创建后进入新任务页,Claude Code 和 Codex 都可选。',
      '打开会话所在工程目录后,侧栏自动切到文件浏览模式。',
      '支持文件名 / 内容搜索、大文件按需加载、语法高亮、Markdown / 表格预览。',
      '上下两层 Tab:上层是打开的会话,下层是打开的文件,可平行切换。',
      'AWB 工作区的文件树会响应文件和 Git 暂存区变化更新状态标记。',
      '文件树读的是 Server 上的工作区(见 awb-workspace);用户要把本机文件放进来,用侧栏的上传入口, 客户端里没有"浏览本机文件夹"的入口。',
    ].join(' '),
  },
  {
    key: 'issue-tracker',
    title: '官方反馈提交',
    oneLiner: `/issue 命令或自然语言发起,agent 对话式整理后经确认卡片提交到 ${BRAND_NAME} 的 GitLab 主仓。`,
    detail: [
      '用户输入 /issue(可带初始描述)或直接说"帮我提个 issue",agent 先追问缺失或含糊的细节,不够清楚时不会急着提交。',
      'Bug 会尽量补齐复现步骤、期望/实际行为、复现频率、已尝试方法和用户同意公开的脱敏诊断摘要;功能建议会澄清使用场景、当前痛点和期望结果。',
      '整理出结构化标题与正文后调用 kwork_issue 的 submit_feedback(顶层工具,不走 call_tool 外壳),系统会尽量隐藏常见密钥、个人路径和邮箱;用户明确同意公开相关日志时传 include_related_logs=true,系统自动生成独立的「相关日志」模块(本机客户端日志,经来源/字段白名单、脱敏和长度限制)。',
      '用户可以在左上角菜单的「问题反馈」查看已提交的反馈。Kwork 每半小时同步一次反馈回复和状态变更，菜单会提示有更新的反馈。',
      '提交前 App 内弹系统确认卡片,用户可编辑标题/正文、确认或取消;最终提交内容以用户确认的版本为准。',
      `提交目标是 ${BRAND_NAME} 自己的 GitLab 主仓, 由 ${BRAND_NAME} 官方 Bot 代为提交: 用户不需要 GitLab 账号、不需要装插件、不需要配 token。不要去找 GitHub, 也不要引导用户自己去开 issue。`,
      `客户端版本 / OS / 界面语言由系统自动附加。创建后告诉用户 issue 编号即可。`,
    ].join(' '),
  },
  {
    key: 'scheduler',
    title: '自动化调度',
    oneLiner: '按 cron 规则自动跑任务(定期分析、工单分拣等),含执行历史,agent 也能通过 MCP 工具自助管理。',
    detail: [
      '基于 cron 表达式创建定时任务,常见用法是每天定时跑一次分析、巡检或周报生成。',
      'Solo 目标推进期间，手动发送的消息遇到订阅限流，目标会等到恢复时间接着推进。已经排队的用户消息优先。',
      'Solo 会话的订阅用量恢复提示可创建一次性自动化，恢复后继续原轮次。用户已接手时，本次运行显示为跳过。',
      'Solo 自动化可选择 Webhook 触发，支持 GitHub 手动配置和通用签名 Webhook。用 schedule_create 或 schedule_update 保存 manual:true 和 webhookTrigger 后，请用户在桌面任务详情的连接设置中复制地址与签名密钥。用户在详情查看投递和运行历史。',
      'GUI 展示任务列表、上次执行结果、失败原因。已执行项可加黑名单防重复。',
      'Solo 侧栏的「整理侧边栏 → 分组 → 自动化归为一组」把自动化生成的运行任务集中到可折叠的「自动化」组。',
      'agent 也能通过 kwork_scheduler 的 MCP 工具(schedule_create / list / get / update / pause / resume / run_now / delete / list_runs)自助创建和管理调度,GUI 与 MCP 看到同一份数据。',
      '保存自动化时校验显式模型和绑定任务。脚本失败的运行详情保留标准错误末尾。启动前检查阻止派发时，运行历史显示失败原因、执行地点和已安排的下次运行。手动重新加载项目自动化时，配置文件不存在会提示本次未加载。',
      '任务用的项目从已有的 Server 工作区里选,引擎可以是 Claude Code 或 Codex;任务结果目前只在客户端的执行历史里看,没有外部 IM 通知通道。',
      '调度数据在桌面本地。Webhook 在桌面离线时先在控制面暂存，到该桌面重新登录启动调度器后派发，待处理事件保留 24 小时。',
    ].join(' '),
  },
  {
    key: 'chat-history-query',
    title: '聊天历史查询(给 LLM 自助拉本地对话数据)',
    oneLiner: 'agent 通过 MCP 工具拉本地 SQLite 里所有 session / message 原始数据,适合做用户级 memory / 知识库整理。',
    detail: [
      '【引用任务】任务元数据的 sessionUrl 是可直接引用的任务链接，用 [任务标题](sessionUrl) 返回给用户。',
      `【是什么】${BRAND_NAME} 的对话消息存在桌面客户端本地 SQLite(按 userId 物理隔离), 但用户原本看不到这些数据, 也无法让 agent 帮忙整理。kwork_helper 的 history 类工具开放了五个只读查询入口, 让 agent 能拿到原始 raw data 与当前输入队列协助用户组织自己的 memory / 知识库系统。`,
      '【五个工具】(1)list_workdirs: 列出所有出现过的工作目录 + session 数 / 首末活动时间; (2)list_sessions: 按 workdir / 时间段 / agent_kind 过滤 session 元数据，并附当前 queuedCount; (3)list_session_queue: 按 session_id 查看尚未消费消息的位置、来源、入队时间、正文摘要与投递状态; (4)get_chat_history: 按 session_ids / workdir / 时间段 / role "按元数据精确捞"原始消息(content / agentMeta JSON 解析后透传); (5)search_chat_history: 跨 session "按内容语义找"——自然语言 query, FTS5 全文(全量、永远可用)+ 向量语义(开启"聊天记录语义索引"后生效)RRF 融合, 返回命中 + 上下文窗口。',
      '【典型用法】"帮我总结这周和 agent 的讨论, 写成 memory 条目" → list_sessions({from: 周一 ISO}) 拿 sessionId 列表 → get_chat_history({session_ids: [...]}) 拿对话 → LLM 提炼成 memory。"我之前聊过 X / 上次怎么解决那个 bug"(只记得内容、不知道在哪) → search_chat_history({query}) 直接语义召回。"我在 xxx 项目里都聊过啥" → list_sessions({workdir}) → get_chat_history。',
      '【向量是增益不是依赖】search_chat_history 在用户没开 embedding / sqlite-vec 不可用时静默退化为纯 FTS, 搜索照常工作; 响应里 vector_used 标明向量是否生效。',
      '【分页】所有工具游标分页, 单次硬上限防炸 context, 但 hasMore + nextCursor 串联多次调用可拿全量, 不会丢信息。',
      '【权限】数据按 userId 物理隔离, 工具允许查当前用户所有 session 的全量历史。',
      '【与 memory-system 的区别】memory-system(kwork_memory)管理的是已经提炼好的 markdown 记忆条目; chat-history-query 给的是原始对话数据本身, 是上游素材。两者通常配合用: 先 get_chat_history 拉素材, 再 memory_write 落条目。',
    ].join(' '),
  },
  {
    key: 'memory-system',
    title: '记忆系统',
    oneLiner: `两层记忆:跨会话共享的 ${BRAND_NAME} 记忆 + 引擎自带的原生记忆,均可通过 MCP 工具读写。`,
    detail: [
      `两层并行:(1)${BRAND_NAME} 记忆(Maker Memory),按项目分区、跨 session 跨引擎共享,可启用 / 禁用 / 重置;AWB 项目与 SSH 项目的记忆存在 Server 上,换电脑、桌面关着时 agent 照样读写;(2)引擎原生记忆,Claude 走 SDK 内置 Auto Memory、Codex 走 app-server 自己那套。设置里也只有这两行。开着 ${BRAND_NAME} 记忆时两个引擎的原生记忆都会被关掉 —— 两套记忆同时写会互相打架。`,
      'Maker Memory 用 frontmatter + body 的 markdown 分片格式,自动维护 MEMORY.md 索引,超大时有 size 告警。',
      'agent 通过 MCP 工具操作:memory_list / read / search / write / delete,以及 memory_consolidate(瘦身)、memory_review(归纳)、session_search(跨历史 session 全文搜索;聊天记录存在桌面本机,AWB / SSH 项目的会话要桌面连着才搜得到)。',
      '用 memory_write 或 memory_consolidate 更新已有记忆时，可以直接传 MEMORY.md 索引里的分片文件名作为 name。',
      '系统提示自动注入记忆使用规则,模型主动决定何时存何时取。',
    ].join(' '),
  },
  {
    key: 'model-effort-switching',
    title: '模型 / Effort 运行时切换',
    oneLiner: `会话进行中切换模型、推理强度、权限模式;模型清单由 ${BRAND_NAME} Server 统一下发。`,
    detail: [
      `【模型从哪来】可选模型是 ${BRAND_NAME} Server 下发的 catalog(含各模型的上下文窗口与计费口径), 用户和 agent 都改不了这份清单; 客户端里没有"添加模型 / 连接供应商 / 填 API key"的入口, 别把用户支使去找。想要某个模型没在列表里, 那是管理员在 Server 侧配的, 让用户找管理员。`,
      '【能切什么】不用重开会话就能换模型、调推理强度 effort(快答 vs 深度思考)、切权限模式。修改对下一条消息生效。',
      '模型名称与 ID 有区别时，模型列表会显示完整 ID。',
      '【订阅归属】不管是普通项目还是 SSH 项目, 跑的都是同一份 Server 侧订阅额度, 不存在"用用户自己的额度"这回事。',
    ].join(' '),
  },
  {
    key: 'awb-workspace',
    title: '工作区在 Server 上(含 SSH 项目)',
    oneLiner: `${BRAND_NAME} 项目的文件与 agent 进程都在 Server 上, 不在用户本机; SSH 项目同理, 只是多一台被操作的远程机器。`,
    detail: [
      `【逻辑路径】${BRAND_NAME} 项目的工作目录形如 awb://<工作区名>/<相对路径>, 这是逻辑路径不是本机磁盘路径。文件真身在 ${BRAND_NAME} Server 上, agent 进程也跑在那里。用户说"我电脑上的那个文件"时先分清: 客户端里看到的文件树是 Server 上的, 本机文件要用侧栏上传进来才存在。`,
      `【SSH 项目也是 ${BRAND_NAME} 项目】工作目录形如 ssh://<主机>/<目录> 的项目, agent 同样跑在 Server 建的临时工作区里、烧同一份订阅, 只是额外用 kwork_ssh 工具去操作那台目标机器。不要理解成"我跑在用户的另一台机器上": 你的进程、你的 cwd、你写的临时文件都在 Server, 要动目标机上的东西必须经 kwork_ssh, 用普通 shell 命令是够不着的。`,
      '【怎么判断当前是哪种】看当前工作目录前缀: awb:// 是普通项目, ssh:// 是 SSH 项目。拿不准就说明, 不要断言文件在用户本机。',
    ].join(' '),
  },
  {
    key: 'async-user-questions',
    title: '异步提问',
    oneLiner: '异步提问可跨轮保留，主代理可查看或撤回当前任务的待答问题。',
    detail: 'Claude Code 用 ask_user_question_async 提问，Codex 用原生异步提问。两个引擎的主代理都可以用 manage_user_questions 查询待答问题，或给出原因撤回已经失效的问题。Solo 和 Team 的多选提问卡用复选框显示选中状态，支持键盘操作。',
  },
  {
    key: 'desktop-passthrough',
    title: '桌面能力透传(浏览器 / 桌面控制 / 本机命令)',
    oneLiner: 'kwork_browser / kwork_computer / kwork_host 的调用落回用户本机执行, 与 kwork_ssh 的方向相反。',
    detail: [
      'macOS 上少了辅助功能或屏幕录制权限时，让用户通过工具返回的设置链接完成授权。电脑被使用时，前台鼠标键盘操作会返回 USER_INPUT_ACTIVE。先选择驱动明确支持的后台操作，或待空闲后重新观察。工具返回 settings_link 时，把链接显示给用户，方便打开本机电脑操作设置。',
      '【落回本机】kwork_browser(浏览器自动化)、kwork_computer(桌面 GUI 操作)、kwork_host(在用户本机执行命令)这三类工具, 调用会从 Server 透传回用户正在用的那台桌面机器执行。所以它们看到的路径是用户本机的路径（例如 Windows 或 macOS）, 和你自己的工作区路径完全不通: 不要把 awb:// 或 Server 上的绝对路径当成它们的参数。唯一的例外是 kwork_host 的 host_upload / host_download: 它们专门在用户本机和 Server 之间搬文件(二进制安全), hostPath 写本机路径, serverPath 写 Server 路径(绝对路径不限工作区, 你账号能读写的位置都行; 相对路径按当前工作区解析)。',
      '【读网页】用 kwork_browser 的 browser 工具 action=read 获取网页可见正文，支持现有标签、单个 URL 或最多四个临时地址。',
      '【连续操作】页面和定位条件已知时，kwork_browser 的 browser action=batch 可串联最多八步，在同一标签页打开、筛选和读取。失败时查看已完成步骤，再从当前页面继续。',
      '【网页操作与登录】直接使用 kwork_browser 的 call_tool 调用 browser。用户已明确授权的步骤直接执行。登录时到确需用户输入密码、验证码、扫码或本人授权的步骤再交接，完成后在原标签页继续。配方按需用 siteguide 查询，编写配方时用 recipeHelp。',
      '【方向相反】kwork_ssh 是 Server 主动出站去连一台目标机器; 桌面透传是 Server 回连用户本机。两者是两个不同的机器, 别混用: 要看用户电脑上的东西用 host/computer/browser, 要动 SSH 项目对应的服务器用 kwork_ssh。',
      '【怎么讲给用户】用户问"你能不能操作我的电脑"答桌面透传这一类; 问"你能不能连服务器"答 kwork_ssh。执行前先说清将要在哪台机器上做什么。',
      '【数字员工】数字员工的 kwork_host 调用只回到本次运行发起时使用的桌面。该电脑须在线，员工能力和该电脑均须开启「本机命令执行」。员工以完全访问权限直接调用，员工开关默认开启，可用 employee_update 的 host_enabled 修改。host_upload / host_download 的 Server 路径以员工本次工位为基准、按员工身份读写。无桌面发起设备的运行没有此工具。',
      '【三选一怎么选】纯命令行、文件和进程用 kwork_host；原生窗口、应用和桌面截图用 kwork_computer；网页结构、交互和登录态用 kwork_browser。侧边栏内置浏览器和独立外置浏览器直连时都能访问用户电脑可达的内网 HTTP(S) 网站。辅助对话用内置浏览器打开的页签显示在主会话侧边栏。外置浏览器可在用户授权后复用日常浏览器登录态。',
    ].join(' '),
  },
  {
    key: 'node-deployment',
    title: '管理员部署执行节点',
    oneLiner: '管理员在管理端填写 SSH 信息、确认主机指纹，后台自动安装节点。',
    detail: '平台运维在准备发布包时提供专用建库账号，节点使用平台现有 HTTPS 入口。管理员从「节点 → 添加节点」填写 SSH 信息，核对主机指纹后自动检查目标环境、选用同版本签名镜像、创建独立库并启动节点。两个引擎检查通过后自动上线；订阅账号需要在当前步骤授权。接管和重装从已有节点的操作菜单进入。节点部署仅供平台管理员在管理端使用。',
  },
  {
    key: 'node-browser-office',
    title: '执行节点浏览器与 Office 转换',
    oneLiner: '执行节点自带 Obscura、Playwright 和 LibreOffice，可在节点工作区运行。',
    detail: [
      '节点上的 Obscura 无头浏览器适用于用户桌面端离线时的网页工作。在节点终端运行 kwork-node-browser text URL 读正文，或 kwork-node-browser screenshot URL output.png 截图。需要操作页面时，用 Node.js require("/usr/local/bin/kwork-node-browser").launch() 创建 Playwright 浏览器，处理完关闭浏览器。桌面侧的 kwork_browser 仍使用用户本机的浏览器。',
      '在节点终端运行 kwork-office pdf 输入文档 输出.pdf 转换后可直接打开 PDF 预览，text 模式提取可识别文本，modern 模式将 doc/ppt/xls 转成对应的 docx/pptx/xlsx。Office 组件可以独立使用。kwork_docs MCP 仍用于生成 Word、PPT、Excel 和读表。',
      'SSH 项目的文件若还在远端机器，先取到执行节点工作区再用这些命令。',
    ].join(' '),
  },
  {
    key: 'operator-isolation',
    title: '账号隔离边界',
    oneLiner: '每个用户在 Server 上有独立的 HOME / 工作区 / 运行状态, agent 读不到别人的数据。',
    detail: [
      `【怎么隔离】${BRAND_NAME} Server 按 operator(登录账号)分配独立的系统用户与目录树: 家目录、工作区、会话运行状态各自独立, 文件权限也按该 operator 设定。agent 以该 operator 的身份运行, 越界读写会直接失败, 不会静默降级。`,
      '【意味着什么】用户 A 的 agent 看不到用户 B 的工作区、会话历史、配置与凭证; skill / command / MCP 配置也是各账号一份, 不共享。想协作只能显式共享内容, 不能靠"你去看看他那边"。',
      '团队数字员工按任务或私聊保留独立工作环境。同一任务续用自己的草稿和 Git 副本；项目文件、已交付代码和分配的 Skills 可在授权范围内共享。',
      '【别猜路径】不要凭上游经验假设某个共享全局目录存在。要找文件就在当前工作区里找, 找不到就问用户, 不要去翻其它账号的路径。',
    ].join(' '),
  },
  {
    key: 'ldap-login',
    title: '域账号(LDAP / AD)登录',
    oneLiner: '管理员在管理端接入 LDAP / AD 后, 绑定了域账号的人用域账号密码登录, 没绑定的照旧用本地密码。',
    detail: [
      '【怎么登录】登录页的账号填 Kwork 账号名或域账号名都行, 密码填域账号密码; 绑定后本地密码不再可用, 改密码要在 AD 里改。',
      '【没开号】域里有、Kwork 还没开号的人用正确的域密码登录会提示"账号还没开通", 要管理员在管理端「域账号」页开号并分配节点后才能用。',
      '【连不上】提示"域认证服务暂时连不上"是 Server 连不到域控, 不是密码错, 找管理员。',
      '【和 AD 同步】Server 每 15 分钟和 AD 对一次: AD 里停用或删掉的人, Kwork 账号会被停用并立即退出登录, AD 里恢复后自动启用; AD 里改了姓名, 显示名跟着改。',
    ].join(' '),
  },
  {
    key: 'team-templates',
    title: '团队模板(Team 模式)',
    oneLiner: '把一个团队空间调好的数字员工、Skill、小队、自动化、自定义工作流、团队快捷操作、任务标签、Skill 标签、共享任务视图发布到全公司模板库, 别的团队空间挑着装、能撤销。',
    detail: [
      '入口: 设置 · 团队模板(发布、模板库、本空间装过的模板), 数字员工页和自动化页页头的"从模板安装", 以及新建团队空间时"从哪开始"选模板。发布、安装、撤销只有团队空间所有者 / 管理员能做, 普通成员只能看。',
      '安装时每一项可以新建、用本空间已有的同类对象(例如 Skill、数字员工或独立工作流)或者不装; 新建 Skill 要配齐它的 Skill 标签，员工要配齐挂载的 Skill，小队要配齐队长和数字员工成员。跳过某项时，依赖它的新建项也一起跳过。复用本空间已有对象时保留它自己的配置，可以跳过它在模板里的依赖。撞名的 Skill 默认直接接上同名的那个。',
      '新建的数字员工默认共用一套引擎和模型, 也可以逐个单独设, 所选模型须在安装人的对应引擎目录里。环境变量只带变量名, 安装时可以当场填值。自动化装完先暂停。已发布旧版模板中的项目和目标可以按原快照安装，目标装完先暂停。根据预览为工作流和共享视图选择本空间的人或项目。',
      '撤销: 删掉这次装进来、还没被用起来的东西(自动化归档), 已有任务或跑过的留下并写明原因; 用本空间已有对象的那些不受影响。',
      '来源团队空间的所有者 / 管理员可以"发布新版本", 版本号加 1; 已装过的空间不受影响, 在安装记录里看到"有新版本"。',
      'agent 侧: kwork_team 的 template 类工具(template_list / template_get / template_preview / template_install / template_installs_list / template_install_undo), 安装和撤销按用户本人或数字员工所有者的角色判权限。凭据、MCP 配置、SSH 主机、项目资源、记忆不会进模板。',
    ].join(' '),
  },
  {
    key: 'team-copy-to-space',
    title: '数字员工 / 小队复制到另一个团队空间(Team 模式)',
    oneLiner: '在一个团队空间调好的数字员工或小队, 直接复制一份到自己也在的另一个团队空间, 不用走模板发布。',
    detail: [
      '入口: 数字员工详情顶栏「⋯」→ 复制到团队空间…; 小队详情顶栏「⋯」→ 复制到团队空间…。弹窗里选目标空间(只列我也是成员的), 确认后新建, 复制的人是副本的所有者。',
      '带上指令、模型、推理强度、头像、谁能用(「指定成员」名单只留目标空间里也在的人)和 Skill: 目标空间有同名 Skill 就接上它, 没有就连文件复制一份。不带环境变量、MCP 配置和凭据、记忆。名字在目标空间撞了自动加 (copy)。',
      '小队: 队长和数字员工成员各复制一份并带原角色, 真人成员只带目标空间里也在的; 项目、任务不跟着走。',
      'agent 侧: kwork_team 的 employee_copy 加 target_space 参数, squad_copy {squad_id, target_space}; 跨空间复制只有用户本人(Solo 里)能做, 数字员工调用会被拒。',
    ].join(' '),
  },
  {
    key: 'team-chat-channels',
    title: '数字员工接钉钉 / 泛微 E10(Team 模式)',
    oneLiner: '把数字员工连到钉钉或泛微 E10 的机器人上, 成员在聊天工具里私聊它、在群里 @ 它干活, 或用 /issue 建任务。',
    detail: [
      '要管理员先在管理端「平台设置 → 聊天工具渠道」打开对应平台(没打开时客户端看不到入口); 泛微还要在 E10 里部署桥接插件、在管理端填桥接令牌。',
      '入口: 数字员工详情「能力 → 集成」连接 / 断开(员工所有者或团队空间所有者、管理员能操作), 团队空间设置「消息渠道」按平台看哪些员工连了机器人。钉钉填企业内部应用的 AppKey / AppSecret(Stream 模式机器人); 泛微填组织级机器人的 Token 和回调密钥, 弹窗里给出要填进 E10 的回调地址。',
      '成员第一次找它会收到一条关联 Kwork 账号的链接, 关联后消息进 Kwork 里的一段对话, 数字员工跑完把结果发回原会话; 群里的对话归连接机器人的人。私聊发 /help 或在群里 @ 机器人发 /help, 平台直接回复命令用法, 不启动数字员工。/new 新开对话, /clear 清掉上下文, /issue 标题 建一条派给它的任务(回执里的任务编号点开会在 Kwork 里打开这个任务)。',
      '钉钉和泛微收到的图片在 Team 对话里显示为文字气泡上方的缩略图，直接点击预览。引用块会用「[引用图片]」标出图片位置。客户端直接发到 Team 对话里的图也是这个附件样式。',
      '泛微: /issue 建的任务每跑完一次, 结果和附件发回原会话; 数字员工回复里的文件也会发进会话; 群里 @ 它时会带上最近的聊天和图片, 它还能翻整个群的聊天记录; 员工详情和设置「消息渠道」里列出机器人聊过的群。',
      '钉钉: 连接时会当场校验 AppKey / AppSecret; 收到消息贴「收到」表情、跑完贴「Done」; 员工详情和设置「消息渠道」里能看到机器人在群里的名字和「近期钉群」(最近 90 天有人 @ 过的群, 团队空间所有者 / 管理员能「忘记」某个群)。机器人名字显示「身份暂不可用」时, 要在钉钉开放平台给应用开 qyapi_chat_manage 权限。',
    ].join(' '),
  },
  {
    key: 'team-share-links',
    title: '用分享链接邀请成员(Team 模式)',
    oneLiner: '团队空间所有者 / 管理员生成一条分享链接发到群里, 有 Kwork 账号的人点开、确认后就以链接的角色加入。',
    detail: [
      '入口: 设置 → 团队空间 · 成员 →「分享链接」页签, 点「生成链接 / 重新生成」, 在弹窗里选加入后的角色(成员 / 管理员)和有效期(24 小时 / 7 天 / 30 天 / 永不)后生成; 一个空间同时只有一条有效链接, 重新生成旧的立即失效, 也可以撤销。页签里显示已用次数和过期日期。普通成员看不到这个页签。',
      '链接是控制面网页地址(管理端「对外访问地址」, 没填用桌面连的控制面地址), 点开后跳到 kwork://team/join/<码> 在 Kwork 里弹出确认页(空间名、谁邀请的、加入后的角色)。点了没反应时, 在聊天工具里选「用默认浏览器打开」, 浏览器询问时允许打开 Kwork。',
      '链接不能用来注册: 没有 Kwork 账号的人要先找管理员开号。已经是成员的人打开会直接进那个空间。按名字搜现有用户直接拉进来的方式照旧可用。',
      'Solo 会话里用户本人(所有者 / 管理员)能用 kwork_team 的 space_share_link_list / space_share_link_create {role, expires_in?(小时, 不给 = 永不过期)} / space_share_link_revoke {link_id}; 返回里的 url 就是给人转发的链接。数字员工看不到这几个工具。',
    ].join(' '),
  },
  {
    key: 'settings-entry',
    title: '设置入口',
    oneLiner: '左下角账号卡(或卡上的齿轮)打开设置; 在团队空间里打开时, 应用设置下面接着当前团队空间的设置。',
    detail: [
      '应用设置(通用、外观、个性化、模型供应商、工具、关于等)跟本机和账号走; 团队空间设置(空间信息、成员、团队模板、状态与工作流、唤醒、标签、属性、快捷操作、偏好设置、通知、评论、代码、MCP 服务器)在同一页下面的"团队空间"一块, 只有从团队空间进设置时才有, 是当前那个空间的。顶部搜索框两部分一起搜。',
      '名字、头像、"关于你"(带给你名下数字员工的介绍)和时区跟人走、所有团队空间共用, 在应用设置 → 通用。',
      'Windows 11 21H2 等不支持系统背景的版本会显示不透明的窗口底色。',
      '客户端升级包在持续低速且支持断点续传时会自动换连接，从已下载的位置继续。',
    ].join(' '),
  },
  {
    key: 'team-command-bar',
    title: '团队命令面板(Ctrl/⌘+K)',
    oneLiner: '团队空间里按 Ctrl/⌘+K 搜任务、项目、成员和数字员工、跳页面、跑命令; 打开任务详情后能「和数字员工私聊这个任务」。',
    detail: [
      '【范围前缀】面板里输入 > 只列页面和命令, # 只搜任务, @ 只搜成员、数字员工和小队; 不带前缀时全部混排。',
      '【视图】输入视图名称或「视图」可直接打开当前空间的保存视图，以及全部任务、我的工作、执行中、已订阅和已延后。「我的工作」包含分给本人、本人名下数字员工及本人关联小队的任务。issue_list 的 my_work、working、subscribed 可读取相同范围里的任务。',
      '【和数字员工私聊这个任务】只在任务详情页出现: 选它进「对话」页, 新对话的输入框先写着这条任务的编号和标题, 没有发出, 用户自己决定发不发; 输入框里原来写过的字接在后面。',
      '【工号】每个数字员工在团队空间里有工号(从 1 顺序发, 改名不变, 删掉后不回收), 详情页属性里能看到; 面板里输入工号也能找到它; 它在项目仓库里干活建的 Git 分支叫 agent/e<工号>/<任务编号>(如 agent/e7/eng-12)。',
    ].join(' '),
  },
  {
    key: 'team-project-files',
    title: '团队项目的共享文件夹与文件页(Team 模式)',
    oneLiner: '项目资源默认是 Kwork 自己存的共享文件夹: 所有数字员工共用一份文件, 不需要 GitLab; 项目详情的「文件」里能浏览、上传、下载、看历史和恢复。',
    detail: [
      '添加: 项目详情 → 资源 → 添加资源 → 「共享文件夹」(默认选中), 不用填任何东西, 可选一个本机文件夹作为初始内容。一个项目只能一个, 移除会连同里面的文件一起删。',
      '数字员工运行开始时共享文件夹被拉进它的工作目录, 运行结束时改动自动传回; 两个员工同时改了同一个文件: 文本改的不是同一处就自动合并, 否则后传回的另存为「名字(员工名 的版本).扩展名」, 执行日志里会写。node_modules / .git / Office 锁文件 / 超过 512 MB 的文件不同步。单个项目上限 2 GB, 每个文件留最近 20 版、90 天。',
      '文件页: 项目详情头部「文件」, 或点资源区里共享文件夹 / Git 仓库的名称(指到那一行也有「浏览文件」)。网盘式列表, 点文件弹出预览(图片、PDF、Markdown、文本、表格; 文本和代码可搜索、复制，常见代码有高亮，无扩展名的项目文件也会识别文本（文本预览上限 2 MiB）; Excel / Word / PPT 用「用系统程序打开」, 打开的是副本, 改完要重新上传), 右上角「上传」里选文件或文件夹, 也能直接拖进来, 「…」里下载、改名、历史版本、删除, 右上角「最近删除」能找回删掉的文件。Git 仓库在同一个页面只读浏览默认分支(要在空间连的 GitLab 上), 目录先显示，文件大小从 GitLab 补齐，未取得时显示「—」。空间所有者、管理员和项目负责人可在有访问权的项目里只读浏览 SSH 机器，从常用目录或远程账号主目录打开，文件下载按块读取。',
      'SSH 和 Git 的文件行可直接下载，文件夹行会打成 ZIP。SSH 目录最多 5,000 个文件，由桌面分块下载后打包；GitLab ZIP 流式下载。共享文件夹的下载在「…」里。',
      '老的「每名员工各一份」的空目录 / 上传资源已经自动转成共享文件夹。',
      'agent 侧: kwork_team 的 project_resource_add {kind: awb, ref: {source: shared}} 加共享文件夹; project_file_list / project_file_download / project_file_upload / project_file_delete 读写有权限的项目共享文件夹。',
    ].join(' '),
  },
  {
    key: 'team-project-repos',
    title: '团队项目的代码仓库(Team 模式)',
    oneLiner: '研发项目的资源可以挂已有的 Git 仓库, 或让 Kwork 在团队空间连的 GitLab 上新建一个; Git 项目里数字员工每个任务在自己的分支上干活。',
    detail: [
      '新建: 项目详情 → 资源 → 添加资源 → 「Git 仓库」页签里点「还没有仓库？在 GitLab 上新建」, 仓库名不填就用项目名, 可以选一个本机文件夹作为第一次提交(不选就是只有 README 的仓库)。仓库是私有的, 建在设置 → 代码里给 GitLab 连接设的「新建仓库放在哪个组」下, main 受保护, 只有 Maintainer 能推和合并。没连 GitLab 或没设组时这个选项不能用, 要先让空间 owner / admin 去设。',
      '数字员工推分支、开合并请求用它自己的 GitLab 账号(员工环境变量 GITLAB_TOKEN), 所以它的账号要在那个组里。',
      '团队空间切换器可以固定常用空间与拖动排序。任务筛选可只看空闲，空闲指没有排队、派发、运行或等待目录的数字员工运行。',
      '展开运行记录的「本次送入引擎的上下文」，可查看引擎收到的文本量，以及技能包的版本、大小和交付状态。已挂载只表示技能可供按需读取。',
      'Git 项目里数字员工开工时不拉代码, 任务用到代码时才检出到自己的工位。等价的 HTTPS 和 SSH 地址会使用项目登记的仓库与分支。拉不下来时员工会在回复里说明原因。检出过仓库的运行结束时平台替它提交没提交的改动、推送任务分支。',
      '编辑项目资源的 Git 仓库地址时，普通仓库地址用仓库的默认分支，粘贴带分支的链接会填入链接指定的分支。',
      'agent 侧: kwork_team 的 project_resource_add {kind: awb, ref: {source: new, name?}} 新建仓库(只能在添加时), {source: git, git_url, ref?} 挂已有仓库, {source: shared} 加共享文件夹, kind: ssh 挂一台远程机器(见「团队项目里的 SSH 机器」)。',
    ].join(' '),
  },
  {
    key: 'team-project-machines',
    title: '团队项目里的 SSH 机器(Team 模式)',
    oneLiner: '项目资源里可以挂一台远程机器(测试机、部署机这类), 登录凭证填在项目上, 项目里的数字员工跑任务时都能直接连, 不用每个员工各自登记。',
    detail: [
      '添加: 项目详情 → 资源 → 添加资源 → 「SSH 机器」, 填地址、端口、账号、登录方式(密码或私钥)和密码 / 私钥, 也可把「主机来源」切到「从 Solo 选择」，在下拉框里选当前账号已经登记的主机。可手填常用目录或点「选择目录」浏览远程机器(员工连上去默认在这里), 选好记得保存。保存时会以你的身份实际登录一次, 登不上就不保存。只有空间 owner / admin 和项目负责人能添加和修改; 密码和私钥存下以后谁都看不到原文, 改常用目录不用重填, 换了地址、账号或登录方式要重填。',
      '员工怎么用: 任务或对话所在项目挂的机器, 在这次运行里出现在员工的 kwork_ssh 主机清单里, id 是 user@host(端口不是 22 时带 :端口), 第一台是默认目标; 每次调用都重验项目和主机权限，资源移除后后续调用立即失效。凭证只交给节点的私有 SSH 工具进程。上传和下载的本地路径须在本次工作目录内。机器不是工作目录: 员工照样在自己的工位里干活, 多个员工可以同时连同一台, 不排队; 在机器上怎么避免互相干扰(各用各的子目录、端口)写进项目描述或 Skill。员工的 SSH 工具开关关着时拿不到机器, 但任务照样派得进来。',
      '老的 SSH 资源(以前当工作目录、没存凭证的)照旧按员工各自登记的同名主机去连, 编辑时补上登录信息就变成项目共用的。',
      '适合: 在测试机上装好浏览器 / Playwright 跑无头 UI 测试、截图录屏, 跑部署脚本、看日志; 跑出来的报告和截图要及时传成任务附件, 机器上的临时目录不算交付。',
      'agent 侧: kwork_team 的 project_resource_add {project_id, kind: ssh, ref: {host, port?, user, auth, dir?}, secret, label?} / project_resource_update {resource_id, ref?, secret?, label?}(不带 secret 就沿用存的那份), 登录失败返回 team_ssh_login_failed, 没权限返回 team_ssh_machine_forbidden; project_resource_list 只回 has_secret, 不回凭证。',
    ].join(' '),
  },
  {
    key: 'team-issues',
    title: '团队任务筛选与保存的视图(Team 模式)',
    oneLiner: '任务列表可以按"我订阅的"、"已读状态"(未读 / 已读)筛, 保存的视图数字员工也能读; 唤醒条件可以等另一个任务变为阻塞。',
    detail: [
      '入口: 团队空间的任务页, 筛选浮层里有"我订阅的"开关, 只看我订阅了的任务(退订的不算); 存成视图后这个筛选也跟着存。"已读状态"可选未读 / 已读: 未读 = 数字员工跑完这条任务后我还没打开过, 侧栏置顶的任务此时右侧有圆点, 打开任务后圆点和未读都消失。删除任务只有创建者、创建者名下数字员工的所有者、空间所有者 / 管理员能删, 其他人的删除入口置灰并说明原因。',
      '归档: 已完成 / 已取消的任务在「…」菜单里能归档, 归档后默认列表、看板和搜索里不显示(按编号搜仍能找到), 筛选浮层打开"含已归档"一起列出; 任务详情顶上有"已归档"灰条可直接取消归档, 重新打开任务(改回没结束的状态)也自动取消归档。设置 → 团队空间 · 空间信息里"自动归档已结束的任务"可选 7 / 14 / 30 / 90 / 180 天, 结束后这么久没再动过的任务每小时扫一次自动归档, 默认关闭。kwork_team 的 issue_archive {issue_id, archived} 归档 / 取消归档, issue_list 的 archived 参数取 exclude(默认) / include / only。',
      'agent 侧: kwork_team 的 issue_list 有 subscribed 参数(按运行所有者的订阅); view_list / view_get / view_issues 读任务页保存的视图(只看得见所有者自己的和共享的), view_issues 按视图保存的筛选、排序、隐藏的状态列列出任务, 一次最多 100 条, 返回的 next_offset 不为空就带它当 offset 接着取。',
      '「我的任务 → 我创建的」含本人创建和在私聊或快速创建中直接请数字员工代建的任务。任务详情显示实际创建者及请求人，issue_list 的 created_by_user_id 可按这套口径筛选。',
      '收件箱有收件箱、已延后和已归档三个入口。全部归档需要确认，最近一次归档可按 Z 撤销。个人通知设置可选成功触发数字员工后归档，也可静音小队交接评论。项目详情可订阅项目，项目完成率排除已取消任务。团队用量按员工和小队分别展示。Solo 可用 project_subscription 和 issue_inbox_snooze 管本人的订阅与延后。',
      'issue_comment_add 可传 request_id，网络结果不明时用同一 ID 重试同一评论。issue_update 修改描述时要带读取该正文的 issue_get revision 作为 expected_revision。遇到修订冲突先重读和合并。autopilot_create 需要从 employee 和 squad 中选一个执行人。',
      'kwork_team 的 inbox_list 可按项目、类型和已读状态查询本人的当前或归档通知。个人模式可用 inbox_update 将选中的通知标为已读、未读、归档或恢复，归档与恢复同一任务的一组通知。action 填 archive-all-read 可归档最新一条已读的所有通知组，project 可限定项目。数字员工只有在本轮运行的可信上游发起人是员工所有者时，才能读取该所有者的通知。issue_subscriber_list 返回真人订阅者的通知强度。',
      'Team 对话可以对数字员工已完成的回复加批注，随下一条发送；对话导航支持一键全部已读。任务评论或回复里敲斜杠，能选快捷操作或不唤醒员工的 /note；继续输入技能名会即时列出当前接收员工已启用的技能，选中后随评论送给该员工。对话输入框也可用斜杠选技能。',
      'Team 在宽窗口底栏点「问 Kwork」可打开浮窗新建数字员工对话，从浮窗标题下拉查看最近对话。窄窗口使用右下角的圆形对话按钮。团队空间设置 → 偏好设置可选快捷对话助手，再用 Ctrl+Shift+J（macOS 为 ⌘⇧J）打开新浮动对话。运行中的私聊默认把纯文字交给当前运行，文件和斜杠技能等当前运行结束。提示会显示发给哪一轮，没送达的文字自动排回队列。',
      'Team 对话里的数字员工可用 chat_wakeup_create 在原对话约定后续。支持到点提醒，也可以在任务状态变化、子任务完成、运行结束、成员回复或已同步的合并请求变化时跟进，还可以限期定期检查。替用户请求答复、评审、决定或交办后，若用户需要结果就在答复前安排跟进。chat_wakeup_list / chat_wakeup_update / chat_wakeup_cancel 管当前对话，定期检查用 chat_wakeup_checkin / chat_wakeup_finish。用户在原对话看进度、取消或重试失败的汇报。',
      'Team 私聊的消息、附件和草稿只对创建者可见。挂项目可读取项目上下文，私聊里的本地改动保留在对话工位，只有明确发布时才进入项目。数字员工管理工位只显示可管理的共享工作目录。',
      'Team 对话发送遇到连接中断，可以重试原输入。服务器返回首次接收的回执，同一提交只派发一次；对话历史显示当前仍保留的消息。',
      '工作流步骤可交给小队，由队长接手。新建工作流状态时可指定图标。issue_status_list / issue_status_get 可读团队状态库，所有者和管理员可用 issue_status_create / issue_status_update / issue_status_archive 管理状态。图标填空字符串可恢复分类默认图标。任务或命名工作流仍在使用的状态暂不能归档。',
      'Team 项目详情可以切换概览、任务和活动，记住该用户在此项目上次打开的页签。概览显示项目资源，侧栏显示分段进度、每周趋势、负责人和标签分布以及最近动态。project_progress 读取项目统计、历史和预测，并返回各负责人和标签的完成数与总数，project_activity 读取自己可见的近期任务动态，包括历史变更和任务当前状态。issue_list 可用 unlabeled 读取无标签任务。任务被多条前置任务阻塞时，issue_status 或 issue_update 用 waiting_issue_ids 指定任务列表，最后一条解除后唤醒数字员工负责人。小队可选择由队长派活或成员直接交接，squad_update 的 collaboration_mode 可设 leader 或 direct。',
      '任务存在未结束的前置依赖时，指派数字员工或小队会等待。最后一项结束后，数字员工续跑一次，真人负责人收到解阻通知。列表与看板的阻塞标记可打开前置任务浮卡。',
      '小队成员在两种协作方式下都会收到小队简报。小队管理者可在 Solo 用 squad_member_brief 查看成员实际收到的简报。',
      '空间所有者和管理员可在 Team 成员设置给已有 Kwork 账号指定访客项目。访客可从侧栏打开共享项目、参与的任务和收件箱，查看获授权项目的进度、活动、任务和讨论，发评论、管理自己的评论及附件、给评论加表情、提及项目中的真人，也可以管理自己的任务订阅和评论后的通知归档。Solo 可使用 guest_project_list、guest_project_progress、guest_project_activity、guest_issue_list（participating 可筛选本人参与的任务）、guest_issue_get、guest_issue_comment、guest_comment_edit、guest_comment_delete、guest_comment_react 和 guest_issue_subscription。',
      'Solo 可以通过 kwork_team 的 quick_action_list 查团队空间的快捷操作，用 quick_action_run（preview=true）先看任务评论会写什么，再按用户意图执行。quick_action_create / quick_action_update / quick_action_delete 管理本人有权修改的操作。私人操作只对创建者可见，公开操作由空间所有者或管理员管理。',
      'Team 从任务列表或看板打开任务时，已有的标题和状态先显示，正文和讨论随后加载。收件箱更多菜单的「紧凑显示」把通知改为单行，偏好保存在本机。已归档首屏会在打开收件箱后预加载。Team 成员的收件箱在鼠标停留或键盘聚焦通知时提前读取对应任务及目标讨论，预取不会标记已读。',
      '团队任务侧栏和 issue_pull_requests 只显示与当前 GitLab 版本及文件数对得上的 MR 增删行数，line_stats 为 null 代表暂不能确认。Team 工具：可使用 GitLab MR 链接或已同步 ID 为指定任务关联 MR，解除时也支持任务中唯一的 MR 编号。可以调整该任务合并后的自动完成。Webhook 支持事件动作与载荷字段条件，投递详情会显示未满足的条件与实际值，运行历史可停止有管理权限的仅运行自动化。',
      '任务视图的「显示」可打开合并请求徽标或表格列，查看已关联 MR 的状态与剩余数量。',
      '项目可仅向项目成员开放。私有项目里的任务、评论、附件和文件都按项目名单授权。数字员工访问时，运行发起人和员工所有者都需要在名单。Solo 以用户本人权限调用 project_list / project_get，可用 project_create / project_update 设置 visibility 和初始 member_ids，用 project_member_list / project_member_add / project_member_remove 管理名单；团队空间所有者可在空间信息页主动加入私有项目。项目列表的表格、看板和显示偏好按用户同步。',
      '项目可归档或恢复，归档后保留任务和文件历史，并暂停向该项目建任务的自动化。项目列表支持批量归档和恢复，归档时有影响提示及撤销入口。project_set_archived 返回本次暂停的 paused_autopilot_ids；恢复项目后自动化继续保持暂停，需手动恢复。批量任务更新可以改项目、父任务、标签、日期、子任务阶段和自定义属性，并返回逐条结果。Team 批量工具栏直接提供标签、项目和截止日期，其余操作在「更多操作」。工具 issue_batch_update 支持 validate_only 预检字段。',
      'Solo 可以在团队空间管理自己的保存视图。永久删除任务前，可用 issue_delete 的 dry_run 预检准确范围并取得用户确认，执行后逐条返回删除与跳过结果。',
      '任务时间线按页加载，重复打开长评论时复用 Markdown 解析和代码高亮，Ctrl+F 可查找展开讨论里的历史评论和未发布为评论的运行输出，旧讨论加载失败可重试；可跳到最新活动。父任务的执行记录可查看子任务运行并显示来源，issue_runs 支持 include_descendants，wait_reason 区分等待数字员工并发名额和等待节点内存。',
      '补建或重开子任务只更新阶段进度。阶段完成时，系统唤醒父任务的负责数字员工，或给负责人发通知。任务详情右侧「产物」显示评论交付的最近 3 张图片和 4 个其他文件。点「查看全部」打开全窗口产物总览，按来源评论分组，可按图片、文档、视频、其他筛选、预览文件或定位回评论。从总览打开的预览叠在总览上，关闭时保留原筛选和滚动位置。',
      'MR 卡片: 任务详情右栏"合并请求"里开着的 MR 显示改动了几个文件和合并状态(可合并 / 有冲突 / 落后目标分支 / 暂不能合并), Kwork 每次收到这个 MR 的 GitLab 事件后去查一次, 推了新提交后要等查完才显示; kwork_team 的 issue_pull_requests 返回同样的 changed_files 和 merge_status。',
      '看 MR 改动: 任务详情右栏"合并请求"里每个 MR 行的「⋯」→ 查看改动, 弹窗里逐文件列出红绿 diff(5 个文件以内默认展开), 数据由服务端用团队空间的 GitLab 连接现取; 文件太多或太大时只列前面一部分, 底部"在 GitLab 中查看"看全的。kwork_team 的 issue_pull_request_diff {issue_id, pull_request_id} 取同一份逐文件 diff(pull_request_id 来自 issue_pull_requests)。',
      '事件唤醒: 等另一个任务时可以选"进入待验收""阻塞"或"完成 / 结束"; 阻塞只认阻塞状态本身, 不认待验收。等关联的 MR 时可以选"有合并冲突": 只认当前提交上查出的冲突, 结论来自定时查询 GitLab, 可能慢几分钟。',
      '任务侧栏的唤醒历史可重新启用关闭的子任务系统规则。自动化 → 唤醒展示空间默认规则, 所有者和管理员可从这里进入现有设置。',
    ].join(' '),
  },
  {
    key: 'team-mcp-tools',
    title: '让 AI 通过 kwork_team 操作团队空间(Team 模式)',
    oneLiner: 'AI 能管工作流(数字员工按所有者的权限), Solo 会话里还能管唤醒、保存的视图、目标; 都能按次重跑运行、导入本地 Skill 包; 建任务时同一项目同一父任务下已有同名没结束的任务会被拦下。',
    detail: [
      '工作流: kwork_team 的 workflow 类工具 workflow_list / workflow_get / workflow_create / workflow_update / workflow_delete / workflow_handoff_set, 以及 project_workflow_get / project_workflow_set; workflow 参数收 id、名称或 default, 步骤的 handler 写 none / project_lead / 成员或数字员工名字; 改步骤或切项目时有任务停在被去掉的状态上要给 status_mapping, 先带 dry_run 看计划。改 / 删限工作流的 owner 和空间 owner / admin, 切项目限 owner / admin 和项目负责人, 和设置 → 团队空间 · 状态与工作流页面一致。',
      'Solo 会话(用户本人)另外能用: issue_wakeup_* 给任务建 / 改 / 删唤醒(不填 employee_id 时唤醒任务的负责员工, 负责人不是数字员工就要填); view_list / view_get / view_issues 读保存的视图; 项目共享文件夹 project_file_list / project_file_download / project_file_upload / project_file_delete; 目标 goal_list / goal_get / goal_runs(目标用量算进去的每次运行: 目标自己的加它任务上的, 新的在前) / goal_create / goal_update / goal_pause / goal_resume / goal_reopen / goal_cancel / goal_comment。goal_update 只改给了的字段: 五段、负责人(owner)、额度 token_budget(给 0 是不限)、截止日 due_date(空串清掉); 因额度用完暂停的, 调高到够用就自动接着跑; 改了截止日或换了负责人再 goal_resume; 评估进行中改了达成条件, 评估按新条件重来。goal_create 按五段写: 最终目标(title, 可加 description)、改动范围 scope、约束 constraints(不许做的事)、达成条件 done_when(必填, 一行一条; 定性(某件事做到了)或量化(某个数到了多少)都行, 但每条写清拿什么验证: 看代码、跑命令、看报告, 说不清怎么验证的评估判没达成)、停止条件 stop_if(碰到就停下来找人), 外加负责人、额度 token_budget(可选, 不给就是不限; 设了上限, 用到八成提醒提出人一次, 用完暂停, 调高或改成不限后自动接着跑)、截止日。建好立即开工: 负责人拆任务去做, 认为做完后先自查再交审计, 由独立的 AI 评估(全新会话, 自己读代码、跑命令)逐条核对达成条件、范围和约束, 全部满足才算达成, 不用人验收, 人也不能手动标达成(评估判达成后人可以重开); 人可以随时暂停(goal_pause)、继续(goal_resume)、取消; 碰到停止条件或连续 3 次评估不过就暂停找人。连续 3 轮没进展会开新会话换个办法, 再连续 3 轮没进展就暂停找人。负责人能交代在等(等哪几个任务、到哪天再看; 要等人就把任务标阻塞写明找谁做什么, 那个人收到挂在目标上的解阻请求(每人每个目标一条没读的, 点开是目标页, 在目标上回一次, 负责人去改任务); 数字员工不能把目标下的任务分给人; 在等时平台不定时开轮, 等的任务变了或有人在上面回话、目标下有任务交付或失败、人在目标上留言(goal_comment)或到点才叫醒它, 详情标题下写在等哪几个任务。目标下的合并请求也由同一种评估审分支, 通过才由平台合并。这些目标工具只给人: 数字员工不能建目标(ADR-0032), 也不能自己判达成或收尾, 它负责的目标用 goal_submit / goal_stop / goal_ledger_update 等。',
      'issue_rerun_task {run_id, fresh?}: 失败或已取消的那次运行按原来的员工和上下文再跑一次(任务换了负责人也一样), 默认续接原会话, fresh 为真时新会话; 同一次运行的重跑还没结束时再调回 coalesced。',
      'Team 任务详情 → 执行日志 → 运行次数可打开运行记录，默认看 Token，可切换费用和工作时长。支持包含子任务，按日看小计，展开一行看触发摘要、模型、分支、缓存命中和用量拆分。issue_runs / goal_runs 返回四类 Token 和估算费用，未定价时 cost_breakdown 为 null。issue_runs 也可看到因 Kwork 额度暂停后已排好的重试。管理员提高额度或重置用量后，控制面每分钟检查一次，额度恢复就放行这条重试。',
      '同名任务: 在同一项目、同一父任务下已有标题相同(不分大小写、多余空格不算)且没完成 / 没取消的任务时, 新建任务弹窗、从评论建子任务、issue_create 都会被拒(409 active_duplicate_issue, 带那条任务); 弹窗右下角提示"已有同名任务"和「查看」按钮。确实要再建一条时 issue_create 传 allow_duplicate: true。自动化建的任务不受影响。',
      'Kwork 的小队与自动化工具按本次运行发起人的权限执行。项目内运行创建自动化时默认挂当前项目，规则改挂也受运行项目限制。独立运行和历史投递按派发时的项目范围授权。',
      '内置助手 Kwork: space_create 只建空间、不带 Kwork; 用户要团队助手时接着调 employee_assistant_enable {engine, language(zh / en), model?, thinking_level?}(模型和思考强度一起给或都不给, 不给取所有者目录里该引擎的默认), 一个空间只有一个, 已有就原样返回 created=false; 数字员工要开了"允许管理员工"才看得到这个工具。',
      '数字员工的 SSH 主机: 每个员工各登记各的, 存在它自己的 ~/.ssh 下, 不跟所有者共享, 也不是团队空间共用的; 用户在「设置 → 远程主机」加的只给他自己的 Solo 会话用。界面入口是员工详情「SSH 主机」页签，在「＋ 添加」菜单中点一台 Solo 主机即可复制，复制后两份配置各自独立; agent 侧 employee_ssh_host_list / employee_ssh_host_add {employee_id, host_id, host, port?, user, auth(password / key), secret} / employee_ssh_host_test / employee_ssh_host_update / employee_ssh_host_remove, 添加和修改会以员工身份实际登录一次, 登不上就不保存; 列表不返回密码和私钥。权限同 employee_update(员工的所有者、空间 owner / admin; 数字员工按它所有者的权限)。员工要开着 SSH 工具开关才连得上: employee_update 的 ssh_enabled, 和 memory_enabled、docs_enabled 一样只有用户本人(Solo 里)能改, 数字员工改会被拒。',
      'Solo 远程主机与数字员工 SSH 主机页面都会在主机行显示测试失败原因。提示主机指纹变更时，先向主机管理员核对指纹，再修正执行节点上对应账号的信任记录并重新测试。',
      '数字员工的全局指令最多 32,000 个字符，可在员工详情的「指令」页签编辑，也可通过 employee_create / employee_update 设置 instructions。',
      '管数字员工: 员工详情里能做的 agent 都能做。employee_update 还能换引擎(engine 和新引擎的 model 一起给)、改「允许管理员工」(allow_manage_employees, 只有空间 owner / admin 本人); employee_transfer {employee_id, to} 转交给另一位成员; employee_delete 永久删除(连节点上的 Linux 账号和工位一起删、不能恢复, 调之前先跟用户确认, 先用 employee_disk_usage 看能腾出多少); employee_cancel_runs 停掉它全部排队和进行中的运行; employee_usage {days?, tz?}(用量和费用)、employee_revisions(配置改动记录)只读; 数字员工没有自己的额度: 它每次运行的用量都算在叫它干活的人(运行的发起人, 钉钉这类渠道里没有发起人时算员工所有者)的 Kwork 5 小时额度里, 和这个人自己在 Solo 里的用量共用一份, 多建员工不会多出额度, 同事叫你的员工干活也不花你的额度; 那个人额度用完时运行暂停、他收到通知, 额度恢复后自动接着跑(他在个人资料里关了 team_quota_auto_retry 就要手动重试); Skill 单个停用 / 启用 employee_skill_disable / employee_skill_enable, 它在工位里自己装的 employee_local_skill_list / employee_local_skill_disable / employee_local_skill_enable; MCP 除了团队空间库里分配的(employee_mcp_*), 它自己那份配置 employee_own_mcp_list / employee_own_mcp_set / employee_own_mcp_remove, 它在工位里用 CLI 装的 employee_local_mcp_list(只读); 聊天渠道 employee_channel_list(含管理员开了哪些平台、每种要填的字段) / employee_channel_connect {employee_id, channel_type, config} / employee_channel_disconnect {channel_id}, 密钥字段不回传。删除、转交、改它自己那份 MCP、开关类字段只有用户本人(Solo 里)能做, 数字员工看不到或调用被拒; 其余按「能管这个员工」判(员工的所有者、空间 owner / admin; 数字员工按它所有者)。',
      'skill_import 除了 url 还收本地 .skill / .zip 包: path(会话工作目录里的文件, 由工具桥读取)或 content_base64。',
      'Team 和 Solo 调用 kwork_team 的 attachment_upload 后，可把返回的 markdown 原样放进团队任务描述。新上传的文件同时用 attachment_ids 绑定，上传时已直接挂到该任务也可以。已有附件用 blob_id 引用。图片可以内嵌或作为可预览的普通链接，不可访问的附件和误写成图片的普通文件会在保存时提示。',
      '回复里的任务 / 项目 / 目标引用: Solo 回复里写成 [编号](mention://issue/<任务 id>) / [项目名](mention://project/<项目 id>) / [目标标题](mention://goal/<目标 id>) 的链接显示成卡片(任务是状态 + 编号 + 标题, 项目是图标 + 名称, 目标是状态 + 标题), 悬停看详情, 点了切到 Team 打开详情; Team 的评论、描述、对话里的目标链接也是这张卡片, 目标没有编号, 不会自动识别; 裸写的任务编号只在它的前缀只属于我加入的一个团队空间时才自动变卡片。Team 里数字员工对话的回复同样把当前空间查得到的裸编号变成任务卡片(照 Multica)。',
    ].join(' '),
  },
  {
    key: 'desktop-notifications',
    title: '角落角色提醒(Solo 任务结束、Team 收件箱与对话回复)',
    oneLiner: '任务完成 / 失败 / 等你回复, 或收到团队收件箱通知、数字员工的对话回复时, 屏幕右下角弹出 Q 版 Kwork 和一张卡片, 点它跳过去。',
    detail: [
      '卡片三行: 第一行是从哪来(Solo 任务写项目名, 不在项目下写"个人"; Team 写团队空间名和头像), 第二行是任务 / 通知标题, 第三行是怎么了(已完成、执行失败、需要你回复, 或收件箱那一句)。同一时间来好几条只弹最新一条, 第一行右边写"另有 N 条"。卡片颜色跟当前主题和深浅模式走。',
      '点角色: Solo 打开对应任务; Team 收件箱提醒打开收件箱并选中通知、标已读, 对话回复提醒打开原对话。停在 Solo 页面也能收到 Team 的通知。正看任务时抑制该任务的收件箱提醒。',
      '开关: 设置 → 通用 → 通知里"角落角色"三档(始终弹出 / 仅失焦 / 关闭), Solo 和 Team 共用; 某个团队空间不想弹, 在设置 → 团队空间 · 通知关掉"弹出角落角色"(只关这个空间, 收件箱照常收)。团队空间的"对话回复"开启且全局设为"始终弹出"时, 正看对话也会弹出角色并播放完成音。单个 Solo 任务可以设"消息免打扰"。',
    ].join(' '),
  },
  {
    key: 'user-docs',
    title: '使用文档',
    oneLiner: `在 ${BRAND_NAME} 客户端左上角菜单点击「帮助手册」，用默认浏览器打开当前服务器的图文使用文档。`,
    detail: [
      `文档由 ${BRAND_NAME} Server 托管, 地址是登录页「服务器地址」后面加 /help/, 例如 http://192.0.2.227:8787/help/ 。浏览器直接打开, 不用登录。`,
      '内容: 快速上手、核心概念; 个人模式(对话、项目与工作区、引擎模型与权限、目标与计划模式、管理任务、协同模式、自动化、记忆、桌面能力、Skills 与插件、提交反馈); 团队模式(团队空间与成员、数字员工、任务、分配评论与 @、项目与资源、目标、小队、对话与 Kwork、自动化、工作流与唤醒、收件箱、Skills、团队模板、钉钉 / 泛微、用量与额度、命令面板); 客户端安装登录更新、设置; 常见问题。页面路径如 /help/team/goals.html、/help/solo/chat.html。',
    ].join(' '),
  },
  {
    key: 'auto-update',
    title: '客户端更新',
    oneLiner: '客户端检查控制面发布的版本，按来源网段热更新或提示通过共享盘覆盖安装。',
    detail: [
      '启动、后台和「检查更新」都会检查新版本。普通热更会在后台下载，并在重启后生效。',
      '命中管理端「客户端发版」配置的共享盘安装网段时，侧栏照常显示版本和公告，可复制目录路径。',
      '请打开新版提醒中显示的共享盘目录，运行新版安装包覆盖安装。',
    ].join(' '),
  },
] as const;

export function findCapability(key: string): CapabilityEntry | undefined {
  return CAPABILITIES.find((c) => c.key === key);
}

export function listCapabilityIndex(): Array<Pick<CapabilityEntry, 'key' | 'title' | 'oneLiner'>> {
  return CAPABILITIES.map(({ key, title, oneLiner }) => ({ key, title, oneLiner }));
}
