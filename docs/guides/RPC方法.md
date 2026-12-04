# Kwork 核心接口

接口实现以 `server/shared/awb_common` 为准。Control Plane 与 Execution Node 对外能力严格分离。

## 凭证边界

| 凭证 | 签发方 | 使用范围 | 保存位置 |
|---|---|---|---|
| Node access token | CP | 用户直连归属节点；续期与登出也用它 | 客户端 Electron main；节点用 CP 公钥验签 |
| Node credential | 节点自己 | 节点注册、心跳 | 节点自己生成并保管明文（数据目录 `node-credential`，0600）；CP 只在批准时登记哈希 |
| Node admin token | CP | CP 调节点管理接口 | 短期按次使用 |
| Admin token | CP 部署配置 | CP Admin Web 和管理 API | CP 运维侧 |
| Claude OAuth | Claude | 节点执行 Claude | 仅归属节点 |
| ChatGPT 订阅 | OpenAI | 节点执行 Codex | 主凭证仅归属节点；投给 operator 的是只含 access token 与账号 id 的派生副本，经 bwrap ro-bind 覆盖进 `$CODEX_HOME/auth.json`，operator 读得到、写不动、删不掉 |

Node access token 不暴露给 renderer。它含用户、节点、assignment revision 与会话代数，只能访问签发时的归属节点；登出、改密码、停用会让人已发出的票全部作废。

## Control Plane HTTP

### 用户登录

| method | path | auth | body / result |
|---|---|---|---|
| `POST` | `/auth/login` | 无 | `{username, password}` → 用户信息、节点地址、Node access token 与其过期时间 |
| `POST` | `/auth/node-token` | Node access token | 换一枚新的 Node access token，按当前归属节点签发。换不了回 401：`auth_user_disabled`（账号停用或删除）、`auth_session_revoked`（登出 / 改密码作废了这枚票）、`auth_invalid`（票无效或过期超过宽限）；客户端据此清登录态回登录页并说明原因 |
| `POST` | `/auth/logout` | Node access token | 作废该账号已发出的全部节点票 |
| `GET` | `/health`、`/ready` | 无 | 返回 `role=control-plane` 与依赖状态 |

客户端向当前填写的 CP 提交账号密码。登录后，用户业务请求不经过 CP。

### 节点注册

| method | path | auth | notes |
|---|---|---|---|
| `POST` | `/node/register` | Node credential | 节点注册并取得用户投影和配置 |
| `POST` | `/node/heartbeat` | Node credential | 上报资源、Claude 状态、活动会话、用量和投影 revision |

### 管理与发版

| path | auth | notes |
|---|---|---|
| `/admin`、`/admin/{path}` | Admin token | 唯一的 Admin Web |
| `POST /rpc` | Admin token | CP 的 `admin_*` 方法（见下） |
| `POST /admin/client-releases/assets` | Admin token | 上传安装包 / hotfix.zip 等发版资源 |
| `GET /client-updates/manifest-{platform}.json` | 无 | 该平台的版本清单 |
| `GET /client-updates/notice/{platform}/index.json`、`/{version}.json` | 无 | 更新公告索引与单版本公告 |
| `GET /client-updates/files/{path}` | 无 | 安装包与 hotfix 文件下载 |

CP `admin_*` RPC 分组：

| 前缀 | 覆盖 |
|---|---|
| `admin_node_*` | 节点创建 / 查询 / 更新 / 自注册审批（`admin_node_registration_list` 待审批列表、`admin_node_registration_approve` 批准、`admin_node_registration_refuse` 拒绝）；以及经 node admin token 代理到节点的运行时快照、资源、设置、模型目录与连通性、Claude 凭据（status / sync / verify / clear）、用量、会话列表、停会话 |
| `admin_operator_*` | 用户增删改查、指派节点、重置密码、生命周期（suspend / resume / archive / set_active）；以及代理到归属节点的用户详情、工作区、配额、doctor、provision、runtime stop、用量、数据清理、会话与进程列表 |
| `admin_operator_migration_*` | 用户跨节点迁移：`admin_operator_migration_plan`（预检）、`admin_operator_migrate`（启动后台作业）、`admin_operator_migration_status`（按 migration_id 或 user_id 查进度）、`admin_operator_migrate_cleanup_source`（成功后删源节点上的账号和数据，只留历史日汇总）、`admin_operator_migrate_cancel`（冻结前取消，删目标暂存）、`admin_operator_migrate_discard`（失败后放弃续传，删目标暂存） |
| `admin_usage_overview` | 跨节点用量汇总 |
| `admin_platform_settings_*` | 全局平台设置 |
| `admin_global_model_*` | 全局模型目录刷新、连通性测试、override 增删 |
| `admin_client_release_*` | 客户端版本 list / get / save / publish / withdraw |
| `admin_client_log_list` | 客户端日志上报的**编号清单**（列表 / 环境 / 时间）。上报由控制面存在对象存储里，这里直接列，按接收时间倒序（`errors` 恒为空，保留给旧管理端）。正文按天从「日志」页下载（见 `admin_log_*`），没有单独读取接口 |
| `admin_log_*` | 「日志」页：`admin_log_options` 列归属候选项（控制面 / 节点 / 账号）、`admin_log_day_list` 列某天某归属的日志文件清单、`admin_log_file_download` 取单个文件字节（**只下载、不预览**）。归属是一个面（`service` / `node:<id>` / `operator:<用户名>`）；账号的上报正文按 `user_id` 在任意节点上筛（用户换过机器时上报不在归属节点） |

用户创建和编辑时必须显式指定节点；不自动分配，也不限制单节点人数。客户端版本只在 CP 发布。

## Execution Node RPC

`POST /rpc`

```json
{
  "method": "<name>",
  "params": {}
}
```

请求使用 `Authorization: Bearer <node_access_token>`。成功返回 `{ "result": ... }`，失败返回 `{ "error": "...", "code": "..." }`。

### 工作区与文件

| method | params | result / notes |
|---|---|---|
| `whoami` | — | 当前用户投影和节点身份 |
| `workspace_list` | — | 工作区列表 |
| `workspace_create` | `name` | 创建工作区 |
| `workspace_get` | `name` 或 `id` | 工作区详情 |
| `workspace_delete` | `name` 或 `id`, `confirm_name` | 永久删除自己的工作区（账本行 + 磁盘目录）。`confirm_name` 必须与工作区名全等；`default` 拒绝删除 |
| `workspace_exec` | `workspace`, `cmd`, `cwd?` | 工作区内一次性命令 |
| `workspace_exec_syntax` | `workspace`, `cmd`, `cwd?` | 同 `workspace_exec` 的 shell 只解析不执行（`-n`），退出码非 0 即语法错误 |
| `git_status` | `workspace`, `cwd?` / `path?` | 文件树 git 装饰：`{is_git_repo, files:[{path,kind}], truncated}`。kind 为 untracked/added/modified/deleted/renamed。不含 diff |
| `git_check_ignore` | `workspace`, `paths`，`cwd?` / `path?` | 文件树 gitignore 置灰：对已列出的相对路径跑 `git check-ignore`，返回 `{paths, truncated}`。失败空列表 |
| `review_evidence` | `workspace`, `cwd?` / `path?` | 桌面「审查」第一眼的 git 证据（status + 带上限 diff，已脱敏）；工作树会话传 `.kwork-worktrees/<name>` |
| `git_exec` | `workspace`，`argv` 或 `commands`（二选一），`cwd?`，`stdin?`，`timeout_sec?`，`max_stdout_bytes?` | 桌面「审查」面板的 git 通道：以 operator 身份在工作区跑白名单 git。单条返回 `{exitCode, stdoutBase64, stderr, truncated, timedOut, workspaceRoot, cwd}`；`commands` 为同形对象数组（最多 32 条），一座沙箱顺序执行，返回 `{results, workspaceRoot}`。argv 是位置参数数组（不过 shell）；读命令白名单见 `git_exec.READ_COMMANDS`，写命令为 add/apply/clean/commit/fetch/push/reset/restore/rm（`fetch` / `ls-remote` 也供新建工作树取远端默认分支作基底）；`--output` / `--exec` / `--upload-pack` / `--receive-pack` / `--ext-diff` / `--textconv` 一律拒绝，`config` 只允许 `--get/--get-all`。写命令按工作区串行 |
| `model_oneshot` | `prompt`, `agent`（`claude-code` \| `codex`，pi 不走此通道）, `model?`, `max_tokens?` | 单次文本补全，桌面所有辅助模型调用的唯一通道（会话自动起标题、重命名 Magic、置顶卡摘要、help 兜底、Auto 审阅、提交信息生成）：`{text, model, elapsedMs}`。不是聊天通道——无工具、无流式、无上下文；prompt ≤ 24000 字符、`max_tokens` ≤ 1024、输出 ≤ 4000 字符。模型缺省取目录里的轻量档（flash / lite / mini / haiku / nano / luna）。token 用量记进 operator 账但打内部来源标签：只有管理端看得见，桌面用量页和 5 小时额度都不算它——辅助调用不是用户要的，也不该由用户的额度买单 |
| `fs_list` | `workspace`, `path?` | 目录列表 |
| `fs_tree` | `workspace`, `path?`, `cap?`, `max_depth?` | 一次性整树遍历（带上限和 ignore），桌面 `@` 引用和查找器用 |
| `fs_grep` | `workspace`, `pattern`, `path?`, `case_sensitive?`, `max_matches?` | 工作区内容搜索，桌面文件树的放大镜用：`{matches:[{relPath,lineNumber,lineText,submatches:[{start,end}]}], truncated}`。以 operator 身份跑执行节点上的 `rg --json`（字面匹配不是正则，`submatches` 是行内 UTF-8 字节偏移，认 `.gitignore`，搜隐藏文件，单文件最多 200 条，跳过 2MiB 以上文件和 `fs_tree` 的忽略目录），一次返回不流式。节点没装 ripgrep 时报 `fs_grep_unavailable` |
| `fs_read` | `workspace`, `path` | 读取文本 |
| `fs_write` | `workspace`, `path`, `content` | 写入文本 |
| `fs_write_bytes` | `workspace`, `path`, `content_base64` | 写入二进制 |
| `fs_mkdir` | `workspace`, `path` | 创建目录 |
| `fs_rename` | `workspace`, `from_path`, `to_path` | 移动或重命名 |
| `fs_delete` | `workspace`, `path` | 删除文件或目录 |
| `fs_extract_archive` | `workspace`, `path`, `dest?` | 安全解压 zip |

所有文件路径相对 workspace；拒绝 `..`、绝对路径、盘符、UNC 和跨用户目录访问。`state/` 不对文件接口开放。

### 会话与模型

| method | params | result / notes |
|---|---|---|
| `session_list` | — | 当前用户会话列表 |
| `session_create` | `workspace`, `title?`, `engine?` | 创建会话 |
| `session_get` | `session_id` | 会话详情 |
| `session_set_resume` | `session_id`, resume 字段 | 更新 Claude resume 绑定 |
| `ccmgr_status` | — | 当前用户 cc-mgr daemon 状态；admin 身份返回全节点视图 |
| `codex_status` | — | 当前用户 codex app-server daemon 状态；判活探 socket 能否 connect，不查进程表 |
| `ccmgr_ensure` | — | 确保当前用户的 cc-mgr daemon 已起，返回 socket 路径与状态 |
| `workflow_progress_get` | `id` / `task_id` / `session_id` / `sdk_session_id`, `working_dir?` | 读 operator Claude home 里的 `wf_*.json`；记录在容器 `CLAUDE_CONFIG_DIR`，桌面本机 `~/.claude` 里没有 |
| `task_output_get` | `task_id` / `output_file` / `path`, `tail_bytes?` | 读后台 Bash 任务 `.output` 文件末尾。文件在 operator HOME 的 Claude 临时目录（工作区之外），`fs_read` 够不着 |
| `transcript_list` | `since_ms?`, `max_files?` | 列 operator 自己的 Claude 会话记录文件元信息（path/size/mtime） |
| `transcript_read` | `path`, `offset?`, `max_bytes?` | 从 `offset` 起按整行增量读一个记录文件；文件已删返回 null |
| `model_list` | — | 当前认证模式的节点模型目录、`auth_mode` 和权限能力。网关与订阅目录互不合并。两种模式的目录都**就是**上游 `/v1/models` 的实时清单，`default_model` 恒为 `null`（没有默认模型这个概念，新会话取列表第一个）；清单拿不到时 `models` 为空、`source=unavailable`，不再合成条目顶上 |
| `agent_capabilities` | `agent?` | 指定引擎的能力描述，含当前 `auth_mode`。`agent='claude-code'` 返回 `claude_bin` / `claude_version`，`agent='codex'` 返回 `codex_bin` / `codex_version`；探不到二进制时返回明确的未就绪，不合成版本号 |

产品聊天通过节点 WebSocket 桥，不通过 RPC 启动 turn：Claude 走 `/cc-mgr`（NDJSON cc-mgr 协议），Codex 走 `/codex-app-server`（codex app-server 的 JSON-RPC，**不带 `jsonrpc` 字段**）。两条桥共用同一套 `_ws_auth()`。

### 工作树

桌面「工作树」面板用，托管目录固定为 `<workspace>/.kwork-worktrees/<name>`，分支 `kwork/<name>`；改名前建在 `.cindy-worktrees` / `.xdt-worktrees` 下的照常识别和删除。桌面新建会话勾选工作树、`send_to_session` 的 `use_worktree`、hook 派发都走这组方法。

| method | params | result / notes |
|---|---|---|
| `worktree_detect` | `workspace` | 探测工作区是否是 git 仓库、能否开工作树 |
| `worktree_branches` | `workspace`, `cwd?` | 分支列表 + 当前分支；`cwd` 传 `.kwork-worktrees/<name>` 时 current 是那个工作树自己检出的分支 |
| `worktree_suggest_name` | `workspace` | 建议一个不冲突的工作树名 |
| `worktree_create` | `workspace`, `name`, `source_branch?` | 创建托管工作树，返回 `{name, branch, path, rel, base_repo}`；`rel` 是工作区相对路径，桌面据此拼 `awb://<ws>/<rel>` |
| `worktree_remove` | `workspace`, `dir`, `name` | 删除工作树目录，保留 `kwork/<name>` 分支 |

### 用量

| method | params | result / notes |
|---|---|---|
| `operator_usage` | `days?`（缺省 30）、`slim?` | 登录 operator 只读自己的用量。`slim` 是桌面用量页口径：只回 `daily` / `daily_by_model`（收窄到 30 天）/ `hourly` / `hourly_by_model`，跳过 totals、models、recent_turns 三条扫满 `days` 的聚合。管理员口径是 CP 的 `admin_operator_usage` |
| `claude_subscription_usage` | `refresh?` / `force?` | 这个用户分到的 Claude 订阅账号的余量（5h / 周限）；token 不出节点。另带 `myQuota`：平台自己的每人 5 小时 token 额度，`{used, limit, utilization, resetsAt}`。所有账号共用管理员配置的每日起始时间和时区；默认北京时间 09:00 起每五小时一档，最后一档 05–09 为四小时，见 `quota_status` |
| `quota_status` | — | 本账号这一档：`{limit, used, windowStart, resetsAt(epoch 秒), exceeded}`。桌面在被叫停后轮询它判恢复。有额度上限时，即使未使用也返回固定时刻表的当前窗口，并冷加载本档实际用量；不限额账号返回空窗口 |
| `codex_subscription_usage` | `refresh?` / `force?` | 节点代查 Codex 订阅余量，返回形状与上游 `wham/usage` 一致（`rate_limit.primary_window` / `secondary_window` + `plan_type` + `credits`）；桌面不持票。口径是 OpenAI 的限流百分比窗口，不是 Claude 的 5 小时账单窗口。网关模式下没有订阅余量对象，返回不适用。另带 `myQuota`（与 `claude_subscription_usage` 同形）：那是平台自己的 5 小时额度闸，两个引擎烧同一份预算，与有没有 ChatGPT 订阅快照无关 |

### 客户端日志上报

| method | params | result / notes |
|---|---|---|
| `client_log_upload` | `meta`（含 `uploadCode`）、`logs[]` | 桌面端上报一批**已脱敏**日志；节点转给控制面，按上传编号存进对象存储的 `client-logs/<日期>/<编号>/`。脱敏在客户端做，服务端只校验形状与体量 |

### 反馈 issue

| method | params | result / notes |
|---|---|---|
| `issue_list` | — | 当前用户提交过的 issue |
| `issue_get` | `number` | 单条 issue |
| `issue_create` | `title`, `body`, `type`, `public_name?` | 经节点 Bot 提交到 GitLab 主仓 |

### 技能与插件

| method | notes |
|---|---|
| `skill_list`、`skill_read`、`skill_list_files` | 读取个人或项目技能 |
| `skill_install`、`skill_install_package`、`skill_write`、`skill_uninstall` | 管理当前用户技能 |
| `plugin_list`、`plugin_install_package`、`plugin_uninstall`、`plugin_set_enabled` | 管理当前用户插件。四个都必传 `agent`（`claude-code` \| `codex`）；`plugin_set_enabled` 另传 `name`、`enabled`；增删启停三个还接受可选的 `marketplace`，用于在多个 marketplace 有同名插件时选中用户点的那个（平台 zip 装的在 `kwork-local`，agent 自己 `codex plugin add` / `claude plugin install` 装的在它自己的 marketplace）——不传（目录导入的插件没有 marketplace）则按列表顺序取第一个匹配。codex 的增删启停直接把 `[plugins.*]` / `[hooks.state.*]` 写进`$CODEX_HOME/config.toml`（codex 自己的判据，agent 跑 `codex plugin add` 写的是同一张表），再让活着的 daemon 重读并补 hook 信任；结果在返回值的 `live` 里：`{applied: false, reason: "daemon_not_running"}` 表示没有 daemon 可推，下次 spawn 生效 |

### SSH 远程主机（kwork_ssh）

主机、私钥和已登记项目都存在当前 operator 的 `$HOME/.ssh/` 下，按用户隔离；连接从执行节点、以该 operator 身份出去。见 [ADR-0004](../adr/0004-kwork-ssh-tool.md)。

| method | params | result / notes |
|---|---|---|
| `ssh_host_list`、`ssh_host_add`、`ssh_host_update`、`ssh_host_remove`、`ssh_host_test` | 主机字段 | 管理主机清单；添加前从执行节点测连。list 不返回密钥或密码 |
| `ssh_host_secret` | `id` | 单独取一台主机的凭证，供设置页回填 |
| `ssh_project_add`、`ssh_project_remove` | `host`, `dir`, `name?` | 登记 / 摘掉 `ssh://host/dir` 项目 |
| `ssh_target_get`、`ssh_target_set` | `session_id`，set 另传 `host`、`cwd?` | 绑定会话默认 SSH 目标；`host` 传空即解绑，未登记的 host 拒绝 |
| `team_solo_attach`、`team_solo_detach` | `session_id`，attach 另传 `token` | Solo 会话的团队工具令牌：attach 把令牌和本节点回环入口写进 operator 的 `state/team/solo/<session_id>.json`（`awb-team-mcp.py --session` 每次调用读），detach 删文件 |
| `image_tool_attach` | 无 | Claude 会话起引擎时调。Codex 订阅模式下把本节点回环入口和绑定 operator 的令牌写进 operator 的 `state/image/access.json`（0600），返回 `available: true`；其他模式返回 `available: false`，桌面不挂 `kwork_image` |
| `ssh_fs_list`、`ssh_fs_tree`、`ssh_fs_stat`、`ssh_fs_read`、`ssh_fs_read_chunk`、`ssh_fs_write` | `host`、`path` 等 | 远程主机文件树与编辑器通道。`ssh_fs_read` 拒绝二进制并限 2MiB；下载走 `ssh_fs_read_chunk` 按字节区间取 base64 |

## Execution Node HTTP 与 WebSocket

| path | auth | notes |
|---|---|---|
| `GET /health`、`/ready` | 无 | 返回 `role=execution-node` 和 `node_id` |
| `GET /whoami` | Node access token | 当前用户投影，等价于 `whoami` RPC |
| `POST /fs/upload` | Node access token | 原始字节上传到当前用户 workspace；query 为 `workspace`、`path`，先鉴权再按块读并限量 |
| `POST /fs/operator/put` | Node access token | 以 operator 身份写任意可达路径；query 为 `path`、`workspace?`、`overwrite?`，body 原始字节，`Content-Length` 必填 |
| `GET /fs/download` | Node access token | 下载当前用户 workspace 文件 |
| `WebSocket /fs/watch` | Node access token | 监听当前用户 workspace 文件变化；query 为 `workspace`、`path?`，帧为 `ready` 或 `events` |
| `WebSocket /cc-mgr` | Node access token | Claude 对话、流式结果和工具审批 |
| `WebSocket /codex-app-server` | Node access token | Codex 对话与流式结果；审批封装在 app-server 协议里，无反向 RPC |
| `WebSocket /term` | Node access token | 当前用户工作区终端；query 为 `workspace`、`cols?`、`rows?` |
| `WebSocket /ssh-term` | Node access token | 已登记 SSH 主机的交互终端；query 为 `host`、`cwd?`、`cols?`、`rows?` |
| `POST /internal/claude/oauth/refresh/{operator_id}` | 仅 loopback + 内部 secret | cc-mgr 撞 401 时的换票回调，按这个用户分到的订阅账号续，只返回 access token，永不返回 refresh token |
| `POST /internal/admin/sessions/{id}/stop` | Node credential 或 Node admin token | 停会话 |
| `POST /internal/admin` | Node credential 或 Node admin token | 节点管理 RPC 总入口（CP 代理走这里；节点容器内的本机脚本用本机凭证） |
| `GET /internal/admin/transfer/manifest` | Node admin token | 账号迁移（源）：流式吐出账号文件清单（路径、类型、大小、修改时间、权限、软链目标） |
| `POST /internal/admin/transfer/plan` | Node admin token | 账号迁移（目标）：请求体是源清单，比对暂存树、建好目录与软链、删掉多余条目，回本轮要传的量 |
| `GET /internal/admin/transfer/need` | Node admin token | 账号迁移（目标）：本轮要传的普通文件清单 |
| `POST /internal/admin/transfer/export` | Node admin token | 账号迁移（源）：请求体是 need 清单，流式吐出文件内容帧；`rows=true` 时末尾带账本行 |
| `POST /internal/admin/transfer/stage` | Node admin token | 账号迁移（目标）：请求体是内容帧，边收边写进暂存树并落好属主、权限、修改时间 |

Execution Node 不提供 `/admin/`、`/auth/login`、`/client-updates/*` 或全局管理 RPC。
