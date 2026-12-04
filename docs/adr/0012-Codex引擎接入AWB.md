# ADR-0012：接入 Codex 引擎，只做 Server 侧桥接

- 状态：Accepted
- 日期：2026-09-04
- 相关：部分推翻 ADR-0002 第 5 条「弱化 Codex/IM」；沿用 ADR-0003 的隔离基座

## 背景

ADR-0002 定底座时写了「默认 Skip 云登录硬门、弱化 Codex/IM；Engine 体验对齐 Claude」。
当时的判断成立：产品要先把一条引擎链路做扎实，多引擎是干扰项。

现在推翻这一条，理由有三个，都不是「想多支持一个引擎」这种范围冲动：

**一、Codex 比 Claude 少一层。** 上游 Cindy 已经有整条远程 Codex 产品线，
`codex-remote-transport.ts` 与上游 v0.1.66 零差异，不是本仓自研。更关键的是
Claude Code 没有官方远端 daemon 协议，当年必须自造一层 `RemoteQuery` 伪装成本地 SDK Query；
**Codex 自带 app-server 协议，这一层整个不用建**，桥只搬字节。

**二、门禁是唯一挡路的东西。** `awbHiddenVendors()` 返回 `['codex']` 这一个 vendor 级开关
挡住 9 个入口，而 `CodexAgent` 在 `maker-host/index.ts` 是**无条件构造**的。
也就是说引擎对象一直在，只是入口被藏起来。

**三、前置闸已实测通过。** 见下。

## 决策

### 1. 接入范围：只做 Server 侧桥接

**做**：codex app-server 跑在 Kwork Server，以 operator uid 在 bwrap 沙箱内启动，
桌面通过 WebSocket 桥接过去，桌面只是 UI。工作区、`$CODEX_HOME`、文件读写全在 Server。

**不做**：不把上游 codex 那套本地 UI / 登录接回来。具体地，下列一律不露出——

| 不做的东西 | 为什么 |
|---|---|
| `codex login` 引导 | AWB 凭证在 Server 侧，桌面不持票。看到这个提示意味着 operator 有路子用自己的号跑，绕过平台计量 |
| 会话报错卡的「同步登录态」按钮 | 那个动作是把本机 auth.json 推到远端机器，与多租户模型直接冲突 |
| 本机 codex 用量直连 `chatgpt.com/backend-api/wham/usage` | 要本机 OAuth token。用量要有，但走节点 RPC 代查 |
| 桌面本机 codex-home 的凭证对账（auth-link / -invalidation / -state / -oauth-readiness） | AWB 下没有对账对象 |
| 侧栏「同步此项目的 Codex 任务」 | 读桌面本机 rollout 文件 |

判据是 ADR-0003 已确立的那条：**这台机器归不归 Kwork 管**。归，就接到 Server；
不归（数据源只可能在用户桌面），就不接。

### 2. 隔离基座不变

ADR-0003 的「token → personal_root → 独立 Unix 用户 → bwrap」**继续成立**，codex 沿用同一套，
不需要推翻。codex 只是多一个跑在这个基座里的二进制。

### 3. 凭证：平台持有主凭证，operator 只拿 access_token

认证模式按引擎各存一份（见「修订 2026-09-10」），网关地址与 Key 是平台一份、两个引擎共用。

- **网关模式**：codex 只看到哨兵 `XDT_CODEX_API_KEY`，真 key 由 Server 侧出口 proxy 注入
- **订阅模式**：平台持有主凭证，就是运维在节点宿主机 `codex login` 后整目录读写挂进
  节点的那份 `~/.codex`（容器内 `/codex-login`）。节点不存副本，每次现读；续期交给
  codex 自己，节点以登录目录属主身份起短命 `codex app-server` 调
  `account/read {refreshToken: true}`，由 codex 写回 `auth.json`。operator 的 daemon
  起来后，节点经 JSON-RPC `account/login/start {type: "chatgptAuthTokens"}` 把
  access_token 交给它（托管模式）；daemon 遇 401 发 `account/chatgptAuthTokens/refresh`，
  由节点应答。refresh token 只在挂载目录里，operator 的 `$CODEX_HOME` 里没有 auth.json，
  token 也不进 env。

### 4. 计量后门：出口钉在 session flag，daemon socket 只给 Server 连

operator 能改的东西（自己的 `config.toml`、沙箱里能连上的 socket）都可能把平台凭证
带走或拿去换账号，堵法分两处，网关、订阅两种模式走同一条路径：

- **出口钉死。** spawn 时用 `-c` 钉 provider：订阅模式钉
  `chatgpt_base_url="https://chatgpt.com/backend-api/"` 与
  `openai_base_url="https://chatgpt.com/backend-api/codex"`，网关模式钉平台的
  `model_providers.awbgw`。session flag 压在 user 层之上，operator 改 `config.toml`
  带不走请求；`config.toml` 本身不锁，插件启用和 hook 信任要写在里面（见隔离不变量第 16 条）。
- **daemon socket 只有 Server 连得上。** codex app-server 会把托管 token 交给任何连上来
  的连接（`getAuthStatus`），而 agent 与 daemon 同 uid 同沙箱。所以 socket 目录放在平台侧
  `data_dir/daemon-sockets/<operator_id>/codex/`（上两级 root 0700），daemon 绑好后收归
  `root:root 0700`；Server 经节点自己 `/tmp` 下的短别名直连这个目录里的真 socket（全路径会超过
  unix socket 108 字节上限），不经 operator 树里 codex 建的符号链接。
  `/codex-app-server` 桥上行 `account/` 前缀只放行 `account/rateLimits/read`，同时拦
  `getAuthStatus` 等 v1 认证方法、丢弃非对象帧；token 续期请求由桥自己应答，不下发桌面。

### 5. 用量展示沿用上游限流口径，不并进 Claude 的账单窗口

codex 的余量事实是 OpenAI 的限流百分比窗口，不是 Claude 订阅的 5 小时账单窗口。
展示层原样复用上游已有的 codex 限流 UI，只把取数从桌面直连换成节点 RPC 代查。
`quota/token.py` 不动。

**平台侧计量与展示口径是两回事**：codex 轮次继续按现有 `turns` 表的 token 累计入账，
额度闸与 fail-closed 行为不变。

## 前置闸结论

两道闸都在本机 lab 实测通过（2026-09-04，codex 0.145.0），完整记录见 P1 结论文档：

- **G1 网关支持 Responses API**：通过。正确路径 `{base}/v1/responses`，端到端在沙箱内
  以 operator 身份经网关真出字。
- **G2 沙箱可执行**：通过。linux-x64 产物是静态链接 musl，无动态库依赖，一条
  `/opt/awb/codex` 的 ro-bind 即可；`_sandbox_shell_smoke` 无回归。

## 后果

### 订阅模式的实测结论

订阅模式已在真 ChatGPT Plus 账号上实测（2026-09-30 宿主机 codex-cli 0.159.2；
2026-10-08 lab 节点 codex 0.158.0），逐条记录见
`docs/plans/Codex订阅模式接入待办.md` 的 E1–E13（该方案已办完删除，原文用 `git show 5ee2f8e95a^:docs/plans/Codex订阅模式接入待办.md` 查看），要点：

- 托管模式（`chatgptAuthTokens`）能出字，`$CODEX_HOME` 里不写 auth.json，一轮对话后
  所有文件（含 `logs_2` / `state_5` / `memories_1` / `goals_1` / `sessions/`）扫不到
  token 明文；token 失效时 codex 发 `account/chatgptAuthTokens/refresh`，应答后这一轮
  照常完成（E1–E3）。
- 不钉出口时 operator 一份恶意 `config.toml` 就能把 token 带到自己的监听；加上 `-c`
  钉死后监听零命中（E5、E6）。
- 托管 token 对任何连上 daemon 的连接都不设防（E10），而原先 agent 在沙箱里连得上
  daemon socket（E11）；socket 目录就绪后收归 root，活 daemon 不受影响、agent 连不上，
  daemon 重启照常（E12、E13）。

宿主 CLI 与节点同用一份登录时，节点提前一小时主动续期，宿主 CLI 续期前重读文件直接用新的；
这一点、订阅模式下重跑网关模式的八种撬法、托管模式下 plugin / hook / MCP 是否照常，仍待真机实测（同文 V3–V5）：

- V3：节点提前续期后，宿主机上同时用 codex 跨过一次续期点，两边都不掉线。
- V4：网关模式的八种撬法在订阅模式下重跑一遍。
- V5：托管模式下 plugin / hook 信任 / MCP 是否照常（上次实测它们走 `chatgpt_base_url` 下的 `/backend-api/ps/*`）。

### 与桌面本地 codex 的边界要说清楚

client 里有大量上游自带的「本机 codex CLI + 用户自己 ChatGPT 登录」代码，与 AWB 的
Server 侧代理 codex 是**完全不同的两条路径，命名极易混淆**。文档和 UI 都要说清，
否则 operator 会看到两套矛盾的「连接 ChatGPT」入口。

### Codex 智能调配：扩展目录，不做请求改写

上游 v0.1.74 给 Codex 子代理加了「智能调配」：不再让用户钉死单个模型，而是把更多模型
交给 Codex 按任务挑。桌面版的做法是「生成本机扩展目录 + 由本机 loopback proxy 按子线程
请求里的 `model` 改写路由」。AWB 沿用结论、换掉位置：

- **只扩展目录认知，不碰请求转发。** 网关模式下 codex 连的是平台自己的 AI Gateway
  （`model_providers.awbgw`），网关天生按 `model` 路由；订阅模式下 codex 直连
  `chatgpt.com/backend-api/codex`，同样按 `model` 选模型。两条路径都不需要平台在中间
  改写请求 —— 这是与「经服务器反代订阅流量」那类方案的分水岭，后者才是订阅条款下的
  滥用面。
- **目录必须放平台侧。** 目录声明的是「这个 operator 能用哪些模型」，与
  `models.allowed_model_ids` 的模型分组白名单同源。放进 operator 可写区，operator 改一下
  文件就能把白名单外的模型塞给子代理。所以生成在 `codex_auth.STATE_DIR`（root-owned,
  0440），再 ro-bind 进 `$CODEX_HOME`。
- **订阅模式的候选收窄到 OpenAI 自家模型。** 第三方模型 chatgpt.com 接不住，写进订阅
  模式的目录等于让子代理必然失败；网关模式没有这个约束（网关支持什么就能用什么）。

实现见 `server/shared/awb_common/engine/codex_smart_subagent.py` 与
`server/execution-node/awb_node/session/codex_host.py` 的 `_apply_smart_routing`。

### 发版顺序

**先服务端，后客户端**。Server 先具备 codex 能力，客户端露出入口才有意义。
客户端发版后强制升级，Server 不为旧客户端保留兼容，新增字段不必为旧客户端留可选口。

## 修订 2026-09-10：认证模式按引擎分

实现过程中推翻/细化了本 ADR 的两条决策，记在这里免得后人照旧文实现。

### 认证模式按引擎各存一份

原决策 3 写「两种模式共用现有的全局开关 `engine_auth.mode`（不按引擎分开存）」。
实际需要支持 **Claude 走订阅、Codex 走网关** 共存，所以改成：

- Claude 的模式存 `engine_auth.mode`（库里已存配置的键名，不改名）；Codex 的模式存 `engine_auth.mode.codex`。
- `engine_auth.get_mode(engine)` / `set_mode(mode, engine=...)` / `status(engine)`
  全部按引擎取值，缺省 claude 保持既有调用方行为。
- `build_child_env` 按 `engine` 取自己的模式，并把 engine 传给 `finalize_child_env`
  —— 后者原先自己再读一次平台级单值，不传就会让两个引擎读到对方的档（P0 风险点）。
- 网关地址与 Key 仍是平台一份、两个引擎共用；变的是「每个引擎跑哪种模式」这个开关。
- `engine_auth_set` 改成按引擎切换：切 Claude 只停 cc-mgr、只重建 Claude 出口 proxy；
  切 Codex 只停 codex daemon、只清 per-operator codex proxy 缓存。
- 顺带修掉待办 T4：`ensure_codex_proxy_for_operator` 先判 **Codex** 模式，订阅模式下
  不再白起一个持有真 key 的 loopback server。

### Codex 目录沿用网关名录（不做逐模型探测）

Codex 与 Claude 共用同一个网关、名录同源，所以 Codex 目录直接复用网关探测结果，
**不逐模型探测**——目录刷新与 Claude 一样是一次 HTTP 往返。

曾试过刷新时逐个模型打一次 `/v1/responses` 验证能力，实测在本机网关上是纯成本零
收益（12 个模型探完一个没筛掉，还多花十几秒 + 十几次真实推理），已去掉。要判某个
模型在 Codex 协议下能否用，走管理端「测试连接」（单个模型、按 Codex 协议打一次
Responses，不落目录）。

## 修订 2026-10-08：会话按空闲时长回收，Codex 的杠杆是 archive

Codex 的 thread 挂在 per-operator 长命 app-server daemon 上，除了换凭证 / 管理端操作 /
节点重启这类离散事件，不会被收掉，闲置就白占内存。补这块时实测推翻了若干想当然，
记下来免得后人改回去。

### 真正释放内存的是 `thread/archive`，不是 `thread/unsubscribe`

实测（codex 0.145）：`thread/unsubscribe` 与断开 WS 连接**都不**释放 live runtime，
`thread/loaded/list` 仍会列出该 thread、状态仍是 `idle`；闲置也不会自动回收。只有
`thread/archive` 能让它从 loaded 列表消失。所以回收杠杆是 archive。

代价：archive 过的 thread **不能直接 `thread/resume` 续聊**（回 `is archived. Run
codex unarchive ...`），必须先 `thread/unarchive`。而 0.145 的 `thread/unarchive`
会把 rollout 恢复成功却回一个 `thread-store internal error`（第二发再调反回
`no archived rollout`，反证已恢复）——所以客户端把它当 best-effort，真正的成功判据
是紧随的 resume 能不能过。

### 裁决权放节点，两个引擎共用一个空闲时长

两个引擎的会话内存都在节点上的 daemon 里（Claude→cc-mgr，Codex→codex app-server），
只有节点能同时看到两边、也只有节点在桌面崩溃后仍活着。所以回收由节点侧
`SessionReclaimer`（`session/reclaim.py`）统一做，配置用引擎中立的平台设置
`sessions.idle_ms`，默认 30 分钟，范围
1 分钟 ~ 24 小时，Claude 与 Codex 共用：

- **判据只有空闲时长，没有条数上限。** 距上次活动超过阈值就收，被收掉的会话下次发消息
  靠 `resume` 接上。不设条数上限是因为数字员工同时处理很多任务时，条数上限会让它的
  运行会话互相挤掉；代价是用户离开超过阈值再切回来，多一次 resume 冷启动
- **定时扫描。** 节点启动时挂一个循环，每轮间隔 `min(60 秒, 空闲时长 / 3)`（每轮按
  当前阈值重算，管理员改了下一轮就生效），调 `scan_once()` 遍历有活 daemon 的 operator。
  活动时间只记在两个 daemon 里（Claude 的 `lastActivityAtMs`、Codex thread 的
  `updatedAt`），所以是定时去读，而不是在节点另记一份 TTL。扫描要走 socket 往返，
  放 `asyncio.to_thread` 跑；单个 operator 或单条会话失败只记日志，下一轮重试
- **绝不碰正在跑一轮的会话**：Claude 的 `session/kill` 会 interrupt、Codex 的
  archive 会把 mid-turn 线程摘走，两侧「是否在轮内」都取各自 daemon 的真实状态
- 回收手段按引擎区分：Claude→cc-mgr `session/kill`；Codex→`thread/archive`，对没跑过轮、
  磁盘上没有 rollout 的空 thread，archive 报 `no rollout found`，回退 `thread/delete`
  （非空 thread 不走 delete，它会彻底删掉历史）

2026-11-05 在 8 核 16G 节点上实测：一条正在跑的运行，引擎连同 daemon、MCP 等辅助进程，按整机可用内存
的减少量算约 0.3 GB（RSS 加起来约 0.5 GB，会重复计入共享的二进制页），Claude、Codex 差不多。空闲回收
主要就是在收这部分内存。按内存放行新运行见 [ADR-0031](0031-Team运行按节点可用内存放行.md)。

### 桌面不需要单独的回收器

方案原打算桌面再放一个 idle watcher。实测（两个连接模拟）节点在桌面**持有活跃订阅**
时背后 archive，桌面下次 `turn/start` 收 `thread not found` → 已有的「stale daemon」
重试路径 `thread/resume` → 撞 `is archived` → unarchive 重试 → 发送成功。既有的
「thread not found → resume 重试」正好接住，所以只做节点侧一层，不另写桌面回收器。

## 修订 2026-10-08：Codex 订阅模式接入

订阅模式从「平台自存一份 ChatGPT 凭证、给每个 operator 派生最小 auth.json 并 ro-bind
进 `$CODEX_HOME`」改成上面第 3、4 条的做法，原因都是实测出来的：

- 派生 auth.json 是落盘文件，codex 以 operator 身份要读得到它，operator 的 shell 也就
  读得到；托管模式让 token 只在 daemon 内存里（E1、E2）。
- 自写的 OAuth 刷新没有可靠来源；续期交给 codex 自己、凭证照抄 Claude 订阅的「宿主机
  登录 + 整目录挂载」，运维只学一套做法。
- operator 能改 `config.toml` 把 token 发到自己的地址（E5），能连 daemon socket 直接拿
  token（E10、E11），所以加了出口钉死和 socket 收权。

早先按手册手工导入到 `AWB_DATA_DIR/codex-auth/_platform_chatgpt_oauth.json` 的节点，
没挂 `/codex-login` 时升级后自动迁成 `AWB_DATA_DIR/codex-login/auth.json` 继续用，并
删掉旧文件和各 operator 的派生 auth.json。Codex 订阅模式下的辅助一次性调用（起标题等）
尚未接入。
