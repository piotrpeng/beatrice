<!-- Modified by the Kwork project. -->
# 客户端日志上报：采集、脱敏与崩溃补传

> **状态**：权威开发规则（authoritative）
> **读取时机**：修改客户端日志采集／脱敏／上报链路，修改 `main/logger.ts` 的 main 日志行
> 格式，或修改崩溃判定与待补传标记之前

本文管**日志怎么离开用户的机器**。日志模块本身的约定（统一 logger、不裸 `console.log`）见
[`engineering-conventions.md`](engineering-conventions.md) §1；凭证不落盘见
[`credentials-and-local-storage.md`](credentials-and-local-storage.md)；开关的默认值与
override 语义见 [`configuration-and-overrides.md`](configuration-and-overrides.md)。

需求与设计正文：[`../client-log-upload-requirements.md`](../client-log-upload-requirements.md)、
[`../client-log-upload-implementation-plan.md`](../client-log-upload-implementation-plan.md)。

## 事实来源

| 内容 | 权威来源 |
|---|---|
| 记录边界格式（写侧＋读侧共用） | `apps/desktop/src/shared/mainLogRecordFormat.ts` |
| 本地日志保留天数 | `apps/desktop/src/shared/logRetention.ts` |
| 跨进程契约与上传编号形态 | `apps/desktop/src/shared/logUpload.ts` |
| 来源白名单 | `apps/desktop/src/main/log-upload/sourceAllowlist.ts` |
| 脱敏规则 | `apps/desktop/src/main/log-upload/redact.ts` |
| 体量上限 | `apps/desktop/src/main/log-upload/limits.ts` |
| 上报目标（= 当前登录的 Server） | `apps/desktop/src/main/log-upload/logUploadTarget.ts` |
| 服务端落盘 | `server/shared/awb_common/admin/client_logs.py`、RPC `client_log_upload`（`server/execution-node/awb_node/rpc.py`） |
| 管理端取用 | `server/control-plane/frontend/src/pages/LogsPage.tsx`（统一「日志」页，按天 + 归属，只下载不预览）、控制面 `admin_client_log_list`（按编号定位）+ `admin_log_day_list` / `admin_log_file_download`（清单与下载，客户端上报由控制面直接从对象存储列出和读取） |
| 待补传标记 | `apps/desktop/src/main/log-upload/pendingMarkers.ts` |
| 崩溃判定 | `apps/desktop/src/main/lifecycle.ts`（`isFatalShutdownReason` / `onFatalShutdown`） |

## 1. 三条不变量

这套东西的正确性依赖三条不变量。破坏任一条的后果都不是「功能不好用」，而是隐私事故或崩溃
现场静默丢失。

### 1.1 记录边界是安全不变量，不是排版

`main-<date>.log` 是纯文本按行解析的。上报侧按行首特征
（`MAIN_LOG_RECORD_HEAD_RE`）识别一条记录的起点，并据此判断该记录的来源 scope 是否在放行
名单内。

因此**写侧必须保证：除记录首行外，没有任何行以边界特征开头**。做法是 `emit()` 对 `msg` 调
`escapeMainLogContinuationLines()`（每个续行前置一个空格）。

不做这件事的后果：一条被封禁来源（例如把用户输入写进 debug 日志的功能模块）的多行内容里，
可以嵌入一个伪造的「放行来源」记录头，把对话正文伪装成基础设施日志送出去。

**这两侧是同一条不变量的两半，必须同时满足。** 改动 `logger.ts` 的行格式、改动读侧的切分
逻辑、或者「优化」掉那个前置空格，都必须同时确认另一侧。

存量文件的过渡由**格式哨兵**闭合：logger 每次打开 main 当天文件后写一行
`#cindy-log-format:2`。读侧的信任判据是「**文件第 0 字节就是哨兵**」——满足则整份文件按转义
格式解析，不满足则整份文件一条都不采（`startsWithFormatSentinel`）。

⚠️ **判据必须是「第 0 字节」，不能是「文件里出现过哨兵」。** 哨兵行的形状（记录头 +
`[logger]` + 固定串）完全可以由日志正文逐字构造：只要判据是「出现过」，未转义的存量文件里
就能嵌一行伪造哨兵、后面跟若干伪造的放行 scope 记录头，把对话正文当基础设施日志送出去
（2026-08-04 review 连续两轮命中这一点：先是 `indexOf` 子串匹配，改成整行精确校验后仍可
伪造）。而第 0 字节不可能是正文——新版本新建当天文件后的第一次写入就是哨兵，旧版本的第 0
字节永远是它自己那条真实记录。

代价是**跨越升级那一刻的当天文件整份不可上报**（前半段旧版本写的、后半段追加在哨兵之后）。
只影响每台机器升级当天的那一个文件：更早的纯存量文件本来就一条都不放行，之后的文件哨兵都在
第 0 字节。这笔账是有意认的——用一天的可观测性换一条能自证的信任链。跳过时计入
`stats.filesSkippedLegacyFormat`，便于把「升级当天采到 0 条」一眼归因。

不要为了「多采一点历史」把判据放宽成「出现过哨兵」。

### 1.2 白名单方向不可反转（deny-by-default）

来源名单是**白名单**：只放行确定与用户内容无关的基础设施来源，未知来源一律丢弃。

不能改成黑名单。功能模块会在 debug 级别把用户输入写进日志——语音听写草稿、命令行、搜索
关键词、界面上最后一条用户消息……黑名单逐个封禁不收敛，永远有下一个。

推论：

- **新增诊断来源需要显式加入名单**，这是有意为之的代价，不是待优化项。
- 名单**只增不减**方向上的「增」也要过 review：每条都要写明理由，理由写不出来的不该加。
- `console` 永远不进名单：它是第三方库与任何漏网 `console.log` 的兜底落点，内容不可控。
- **一个 root 只要有任何子 scope 会打用户内容，这个 root 就不该做根放行**，改用
  `ALLOWED_EXACT_SCOPES` 精确匹配。根放行 + 逐条排除是个陷阱：**新增的子 scope 默认是放行
  的**，方向与 deny-by-default 相反。设备互联就是这么漏的——`device-link` 曾作为根放行，
  排除表挡住了 media / mirror 那几个，却漏了 `device-link:ipc`（它在镜像缓存清理失败时把本地
  缓存文件路径写进日志）。`DENIED_SUB_SCOPES` 现在只作为纵深防御保留。
- 需要某个 scope 里的一部分诊断信息、而它整体又混着用户内容时，**拆 scope**，不要整体放行。
  已有先例：`renderer-console` 从 `renderer-guard` 拆出（前者是渲染进程任意 console 正文，
  后者只有加载失败信号）；device-link 的连接层与 IPC 层分开对待；`auth-adapters` 拆出**两个**
  denied 子 scope——`auth-adapters:asset-prep`（全局 skill/plugin/marketplace 资产准备的告警，带
  用户自选 skill·marketplace 名与绝对路径 `cannot link skill X from <path> to <path>`）与
  `auth-adapters:cred-path`（凭证文件 icacls/chmod/rm/硬链失败诊断，带 `auth.json` 等绝对路径——
  脱敏只抹用户名段、路径其余部分仍在），根 `auth-adapters` 只剩不带用户身份/路径的凭证生命周期
  诊断（2026-08-06 review）。**拆 scope 只改上报可见性，本机日志照常写全**。
- 渲染进程转发的日志整类不放行——`writeFromRenderer()` 强制 `r:` 前缀，而匹配是根锚定的。
  不要把匹配改成裸 `startsWith`。

### 1.3 待补传标记：代次令牌 + 原子清除

开发版与正式版共享同一份 userData，两个实例可能并发读写同一批标记。因此：

- 每条标记带**唯一代次令牌**，且令牌进文件名。仅靠时间戳在同毫秒的并发写下会误判成同一条。
- 认领靠**同目录 rename**（原子替换），抢输的实例拿到 ENOENT 直接跳过。
- 清除只删**自己那个 claim 文件名**，绝不会把另一个实例刚写的新崩溃标记误删。
- **仅在「确实传成功且非空」时才清除**。上传失败、采到 0 条，一律还原标记。
- 现在没有「关闭授权即清空标记」这条路径了（授权边界只有登录态，未登录属「现在传不了」）。
  若将来重新引入任何 opt-out 开关，必须同时恢复「关闭即清空全部标记」——用户关掉授权后
  不得在下次启动补传。

## 2. 四层收窄（改任一层前先读这一节）

上报内容的边界靠四层，**不是单层过滤**。日志由客户端直接送到日志服务，中间没有服务端环节可
以再过一遍——客户端这套就是唯一防线。

| 层 | 决定什么 | 实现 |
|---|---|---|
| 1 源白名单 | 读哪些文件 | `collect.ts`：只构造 `main-<date>.log` 与 logs 根的 `agent-<date>.ndjson`。`sessions/**` 与 `*cc-debug.raw.log` **永不构造路径** |
| 2 记录白名单 | 放行哪些记录 | `sourceAllowlist.ts`（deny-by-default，见 §1.2） |
| 3 正则红线 | 抹除敏感片段 | `redact.ts`（宁可多抹，不可漏） |
| 4 字段白名单 + 截断 | 带出哪些字段 | 只有 `ts` / `level` / `src` / `scope` / `msg` 五个字段离开本机 |

`agent-<date>.ndjson` **默认只在崩溃路径附带**。普通手动日志上传（设置页点「上传日志」）
不打开这条流。唯一例外是 `/issue` 反馈：只有调用方把 `CollectRequest.includeAgentLogs`
显式设为 `true` 时才打开——这条开关只由用户明确同意公开诊断信息的 `/issue` 路径传入
（`include_related_logs=true` → `includeRelatedLogs` → `includeAgentLogs`），普通手动
上传不得设。无论哪条路径打开这条流，读侧都**只取 `source === 'proxy'` 且 scope 落在
proxy 根下的记录**（双闸）。同一文件里还有 `maker` 源的日志，那些可能带 agent 提示词
与用户内容。issue 路径复用同一条窄出口与字段重建，不得为了反馈放宽。

⚠️ **proxy 记录不能原样搬 `msg`，必须逐字段重建**（2026-08-04 review P1）。proxy 自己会把
请求体与上游错误体写进日志上下文：

- `logger.debug('▶ inbound request from client', { …, body: dumpBody(rawBody) })` ——
  `XDT_PROXY_DUMP_REQUEST_BODY=1` 时带**完整请求体**，对 anthropic-compat proxy 就是整个
  prompt（对话正文 + 被读进上下文的文件内容）；
- `logger.warn('◀ upstream response (non-2xx)', { …, body: dumpBody(errBody) })` ——
  只要 debug 等级开着就带上游错误体，而它发在 **warn** 级，**光按等级过滤挡不住**。

而 `logger.emit()` 是 `util.format(...args)`，上下文对象会被渲染进 `msg`。所以三道一起上，
缺一不可（`agentLogReader.ts`）：

1. **等级闸**：只放行 info 及以上；等级缺失或不认识按 debug 处理（未知不该比明确的 debug 宽松）；
2. **标记截断**：只取 `msg` 里渲染对象之前那截字面量（对象里的值因此不可能进标记），截断；
3. **标量字段白名单**：`PROXY_FIELDS` 逐个键配窄正则取值，`body` 这类名单外的键**没有出口**，
   与等级无关。形状写窄是要点——用 `.*` 取值等于把「这个值安全」的判断让给写日志的人。

新增可带出的 proxy 字段等同于放宽隐私边界：要论证该键在 debug 打开时也不可能承载用户内容。

脱敏规则**只增不减**：放宽任何一条（缩小匹配范围、提高最小长度、去掉某个形态）都视为隐私
变更，需要重新评审。按**形态**写规则而不是按厂商——厂商清单永远滞后于新出现的 key 形态。

规则**顺序本身是约束**，不是排版：`redact.ts` 的注释逐条写明了理由，改顺序前先读。已经踩过
一次的坑（2026-08-04 review P1）——`token=Bearer <凭证>` 这类「字段名 + 鉴权 scheme」形态，
`sensitive-field-kv` 的值取到空白为止，只会抹掉 `Bearer` 这个词；而独立的 `bearer` 规则排在
它之后，等它跑到时前缀已被替换、正则再也匹配不上，凭证本体于是全程无人处理。现在由
`sensitive-field-auth-scheme` 在 kv 规则**之前**把这种形态一路抹到行尾。新增规则时先想清楚
它与已有规则的先后关系：**先跑的规则做了局部替换，会让后面本该整段抹掉的规则失配。**

另一次坑（2026-08-06 review P1）——字段名被**整体引起来**时闭合引号夹在名与分隔符之间
（`{ 'x-api-key': 'opaque' }`、JSON `"x-api-key":"..."`），`auth-header` 要名后紧跟冒号、
`sensitive-field-json` 要引号紧贴敏感名（不容 `x-` 前缀）、`quoted`/`kv` 要名后紧跟分隔符，
四条全失配，于是带连字符/前缀的头（`x-api-key` 等）的值原样外泄。现由 `sensitive-field-quoted-key`
在其它字段规则**之前**吃掉这种「引号包起来的键」。**别按厂商加 key 形态就以为覆盖了头部字段——
字段名的书写形态（裸 / JSON / 转义 JSON / 带引号的对象键）同样要逐个想到。**

## 3. 授权

**唯一的授权边界就是「登录着一台 Server」（`isTargetConfigured`）。** 日志只回用户自己登录
的那台 Server，不经第三方，所以授权判定就这一条，没有别的开关参与。

- **例行自动上报**：登录着就每天传一次，**没有开关**。这是内网自建部署的取舍——排障物料回
  管理员自己的机器，不需要再叠一层用户偏好。
- **手动上传**：同样只看「已登录」。点击按钮本身就是用户对这一次上传的意图。
- **崩溃路径**：也只看「已登录」。
- 未登录不是「用户撤回授权」，而是**此刻没有可传的目标**（退出登录 / 凭证还没恢复 / 换服务
  器）。所以不清待补传标记，只还原，等登录回来接着补。
- 不做「上传前逐次弹窗确认」：手动路径本身就是用户点的；崩溃路径弹窗在崩溃时刻不可能可靠展示。

> 曾经有一个「崩溃时自动上传」开关（默认关），配套一整套「开关记录读不出来 ⇒ unknown ⇒
> 不清标记」的保守逻辑。**随开关一起去掉了**：没有可读坏的持久状态，也就没有「结论不明确」
> 这回事，`evaluateGate` 现在只返回 allowed / denied(not-configured) 两态。一般化的口径仍然
> 成立：**闸只读该路径判定真正需要的状态**，多读一份就多一份把无关故障传染成拒绝的机会。

### 3.1 例行上报的增量语义（改 collect / runner 前先读）

例行上报一天一次，而 `main-<date>.log` 是**按天**滚、当天持续追加的。所以「今天传过了吗」
不能只看日期——那样同一天重启两次就会把同一份文件整份重传。它靠**字节级游标**：

- 游标文件 `<userData>/log-upload-cursor.json`：每份文件已成功传到的**行首偏移** + 最近一次
  成功的日期（判「每天一次」）。原子写（tmp + rename）；读坏按空处理（最坏多传一段，不丢）。
- **只在发送成功、或采集结果为空时推进**：上传失败游标不动，没上去的那段留在下次窗口里。
- **游标永远落在行首**：没读到 EOF 时退回最后一个换行符，半行留给下次。这样「不丢」与「不重」
  同时成立——半行不会被当记录发出去，完整行也不会因为游标跨过它而消失。反过来，**从游标起读
  时第一行是完整记录**，不能再按「中间切进来的半行」丢掉（否则每传一次丢一行）。
- 例行路径的窗口与上限也和手动不同：回溯 `AUTO_LOOKBACK_DAYS`（7 天，覆盖「关了一周再打开」）、
  **不吃条数裁剪**（裁剪掉的那段会被游标跨过去、再也读不回来），改用
  `AUTO_MAX_BYTES_TOTAL`（8MB/次）摁住日常流量。手动 / 崩溃两条路径不受这些影响。
- 编号由 `(设备, 日期)` **确定性**推出（`deriveDailyUploadCode`），所以同一天重试多次都落进
  服务端同一份文件，而不是摊成一堆碎片。手动 / 崩溃仍是随机编号（那个编号是给人念的）。

## 4. 上报目标

目标 = **当前登录的那台 Kwork Server**，运行期从会话凭证解析（`readAwbSessionCredentials`）。
未登录 ⇒ 目标为 null ⇒ 功能整体关闭。

```
main/log-upload/logUploadTarget.ts   ← 读当前 AWB 会话,取 nodeUrl + operator;残缺一律 null
  ↓
main/log-upload/logSink.ts           ← 按批调注入的 sendBatch
  ↓ createAwbNodeClient().rpc('client_log_upload', { meta, logs })   ← 自带 401 刷 token
节点 client_log_upload                            ← 只转发，节点没有对象存储凭证
server/shared/awb_common/admin/client_logs.py     ← 控制面校验形状/体量后存对象存储 client-logs/<日期>/<编号>/
```

- **不经第三方**。Kwork 是自建部署：账号由管理员发放、工作区在管理员的机器上，排障日志
  再绕去外部 logstore 等于凭空多一个数据出境面，还要额外一套隐私告知才站得住。日志回同一台
  服务器，授权边界就是登录本身，因此**不再叠一道「已同意《隐私政策》」**。
- **凭证不进 `LogUploadTarget`**。该结构只有 `serverUrl` / `operator` 两个字段，且会被写进本机
  日志；token 只活在 `createAwbNodeClient()` 内部。改这个结构时别顺手把 token 塞进来。
- **客户端仍不持有任何长期密钥**：用的是登录换来的 operator token，与其它 RPC 同一份。
- **单批要有超时**。`AwbHttpClient.rpc` 不传 signal、自身无超时，`logSink` 因此自己包一层
  `BATCH_TIMEOUT_MS`。没有它时一个挂死的连接会把整次上报卡住——崩溃即时路径正跑在退出链上。
- 服务端侧的约束：编号直接进路径，所以 `client_logs.py` **独立**校验编号形态（不信客户端）；
  meta 与每条记录都按白名单投影，未知字段丢弃；单批 / 单编号 / 保留天数三道体量闸；
  对象存储里的桶只有控制面能连（排障物料，节点和用户沙箱都读不到）。
- 服务端**不再解析正文**：脱敏在客户端做（§2 的白名单，deny-by-default）。这意味着 §2 的
  「白名单方向」不变量仍是唯一的隐私防线，服务端不构成第二道。
- **管理端按编号找、按天取**：上报统一存在对象存储里，`admin_client_log_list` 由控制面直接列、
  按接收时间倒序。编号查询容忍大小写与缺失连字符：它是**口述**来的，要求
  管理员一字不差地敲回来没有道理。找到之后正文走「日志」页的文件下载（``<归属>-<日期>.jsonl``），
  和进程日志、daemon 用同一套「按天、按归属」的取法。

## 5. 时序

- **不阻塞启动**：启动补传与当天的例行上报都排在主窗口 `ready-to-show` 之后再延迟执行；采集是
  流式读 + 定期 `setImmediate` 让出事件循环。例行上报的**启动那一跳是必须的**——定时器第一跳要
  等满一个检查间隔，而用户很可能开不到一小时就关掉，只靠定时器的话短会话永远不会上报。两条路径
  串行跑（补传完再试例行），避免同时读同一批日志把启动 IO 翻倍。定时器本身只在本地读一个小 JSON
  比对日期，**不发字节**；真正上传一天最多一次（`runDailyUpload`）。
- **不拖慢退出**：崩溃即时路径只同步写一个 <400B 的标记，随后 fire-and-forget。它注册在
  `lifecycle.onFatalShutdown`（**不是** `onQuit`），因此不占 disposer 超时预算、也不推迟其
  起点。新增崩溃时刻要做的事都必须遵守这条——想 `await` 什么就说明放错了地方。
- **崩溃当时的即时上传成功也不清标记**：它拿不到崩溃后的收尾日志，完整现场靠下次启动补传。
  两次上报共享同一 `crashToken`，后台按它归组。
- **崩溃判定复用 `lifecycle`**：自挂 `process` 事件会漏掉渲染进程崩溃（白屏），并把可恢复的
  悬空 promise 误报成崩溃。未知 reason 一律不算崩溃。
- **补传窗口按最早一次未传崩溃放宽**，上限对齐本地日志保留天数；**条数裁剪以「离任一崩溃时刻
  最近」为锚点**。取「最新 N 条」会让崩溃后堆积的新日志把崩溃现场整段挤掉——重试传了一堆无关
  新日志却「成功」，现场永久丢失。
- **锚点覆盖判定以「裁剪后真正上报的记录」为准，不是读到的全部**（`buildFileCoverage`）：多次
  崩溃同批补传时，某次崩溃附近的日志风暴可能占满 `MAX_RECORDS`，把另一次崩溃附近的记录整段挤掉；
  上报仍非空、仍成功，但那次崩溃的现场其实没进上报。若按读到的全部判覆盖，就会把它的标记误清、
  现场永久丢失（同上一条的教训）。`whole`（整份读到即可清标记）也只在「这份文件一条都没被 cap 裁掉」
  时才置位。被保留的标记下次启动会以更聚焦的锚点集重试，最终要么补上、要么随日志过保留期而自然
  清除，不会无限重传。
- **锚点覆盖判定用「最近锚点归属」，不用固定跨度/邻域窗**（`fileCovers`/`anchorOwns`，2026-08-06
  review 多轮迭代）：非整份读到时，锚点 A 算覆盖当且仅当留下的记录里**至少有一条离 A 比离任何其它
  锚点都近**——这正是 `trimByAnchors` 分配记录的同一把尺子。为什么不用别的判据：
  - `[min,max]` 跨度：同日三次崩溃、cap 只留最早与最晚的记录、中间那次全裁掉，中间锚点落在跨度内被
    两端「架桥」→ 误清、丢现场。
  - `a ≤ max` 端点：崩溃锚点由 `beginShutdown` 写日志**之后**才 `Date.now()` 生成，锚点必然略晚于
    最后一条日志；部分读取的超大 main 里「最后一条记录 < 锚点」是常态，会对**真崩溃**误判未覆盖 →
    标记清不掉、每次启动重复上传。
  - 固定邻域窗（±2min）：两次崩溃相隔 90s 时，A 的风暴挤掉 B 的记录，B 的最近 record（其实是 A 的）
    落在窗内 → 误判 B 覆盖、丢 B 现场。
  最近锚点归属对以上三种都对。命中未转义污染而停止时不额外判「未覆盖」——污染段永不解析、其中记录永远
  补不出来，重试无益；只要崩溃邻域已有归属它的记录进上报就清标记，避免对同一份不可读文件无限重传。
- **例行路径的条数上限是 `Infinity`**：它的读窗口是从游标往后的连续一段，而 `trimByAnchors` 裁掉的
  是离锚点最远的记录（例行锚点=现在 ⇒ 裁掉最老那批），游标一旦推进过被裁掉的位置，那些记录就再也
  读不回来。那条路径改用字节预算限体量（`AUTO_MAX_BYTES_TOTAL`）。
- **全链路失败静默**：任何异常收敛成一个 outcome，不弹错误、不影响业务。

## 6. Review 清单

1. 改了 `logger.ts` 的行格式或 `mainLogRecordFormat.ts` 吗？读侧与写侧是否同时确认？哨兵判定
   是否仍然只认**第 0 字节**（放宽成「文件里出现过哨兵」即隐私逃逸）？
2. 给来源白名单加了条目吗？理由写清楚了吗？该来源在 debug 级别会不会打用户输入？
3. 脱敏规则有没有被放宽（范围缩小 / 长度门槛提高 / 形态删除）？放宽属隐私变更，需重新评审。
4. 新增了从本地日志读取的路径吗？会不会碰到 `sessions/**` 或 `*cc-debug.raw.log`？
5. 第四层字段白名单是否仍然只带出那五个字段？新增字段有没有论证过安全性？proxy 记录是否仍然
   **逐字段重建**（等级闸 + 标记截断 + `PROXY_FIELDS` 白名单），没有退回「搬整条 msg」？
6. 标记的清除是否仍然「只在成功且非空时」且「只清自己那一代」？崩溃锚点的覆盖判定是否仍
   **按裁剪后上报的记录**（`buildFileCoverage`），而不是读到的全部——否则被 cap 挤掉的那次崩溃
   会被误判已覆盖、标记误清？
7. 动了例行上报的游标吗（`uploadCursor.ts` / `collect.ts` 的 `startOffsets`/`endOffsets`）？游标
   是否仍然**只在成功（或空结果）后推进**、**永远落在行首**、**只前进不后退**？从游标起读的第一行
   是否仍被当作完整记录（按半行丢掉会每传一次丢一行）？例行路径是否仍然不吃条数裁剪（改回
   `MAX_RECORDS` 会让被裁掉的那段被游标跨过去、永久丢失）？
8. 崩溃时刻新增的动作是否仍然同步且极短、没有进 `onQuit`？
9. 改了上报目标的注入链路吗？除 `dev` 外每个区域仍然必填（缺失即打包失败）？跨区域共用
   服务端仍然独立校验上传编号形态？体量闸还在？
10. 改了 wire 形状时，`client_logs.py` 的 meta / 记录白名单是否同步？（客户端多送的字段服务端会静默丢弃）
    ——不补的话打包会失败，这是有意的。

验证：`bun run --filter desktop typecheck` +
`bun run --cwd apps/desktop vitest run src/main/log-upload src/main/__tests__/loggerRecordFormat.test.ts`，
改 UI 文案再跑 `bun run check:i18n` 与 `bun run check:i18n-glossary`。隐私性用例是**行为锁**，
不允许为了让改动通过而放宽断言。
