# Agent Workbench (Kwork + AWB) — 工作区约定

产品名 **Kwork**，对用户一律这么称呼。`client/` 是上游 Cindy 桌面的 fork，路径和包名里的 Cindy 是工程标识。协作方式、提交规范、机器形态见全局 `~/.claude/CLAUDE.md`。

## Kwork 已上线

有真实用户在用，下面这些按「线上有人」处理：

- schema 变更、本地 SQLite migration 必须自带旧数据迁移
- 插件、凭证、登录态、偏好：升级后用户什么都不做也照旧可用
- 客户端发版后强制升级，控制面和执行节点同版本一起升级；device-link 两端版本可能不同
- 不写新旧版本兼容逻辑：改接口、字段、协议时客户端和 Server 一起改，不留旧端点、旧字段、参数别名，缺参数直接报错不兜底默认值，不探测对端版本退回旧路径，不做滚动升级期的键名翻译。例外只有 device-link 对端和上面两条用户数据迁移
- 有疑虑的破坏性改动先问

## 仓库地图

| 路径 | 职责 |
|---|---|
| `client/` | 桌面 Electron monorepo；`apps/desktop/` 是主工程（AWB 接线、产品模式、登录） |
| `server/control-plane/` | 控制面：`frontend/` Admin Web（build 产物进 `awb_cp/static/admin`）+ `docs-site/` 用户使用文档（VitePress，镜像构建时产物进 `awb_cp/static/help`，CP 在 `/help/` 托管）+ `awb_cp/` |
| `server/execution-node/` | 执行节点 `awb_node/` |
| `server/shared/awb_common/` | 两个角色共用的地基 |
| `server/tests/` | Server 全部 Python 用例 |
| `deploy/` | lab Compose、生产 Dockerfile / 发版脚本 / SQL、宿主 AppArmor 守护 unit |
| `docs/guides/` | 给 AI 读的规范、现状与内部手册 |
| `docs/ops/` | 部署手册，随发布包发给运维，按运维视角写 |
| `docs/plans/` | 在办方案，做完即删 |
| `docs/release/`、`CHANGELOG.md` | 发版说明、公告、每版产物对账 |
| `docs/adr/` | 架构决策记录 |
| `scripts/smoke/`、`scripts/migrate/` | 仓库级 smoke（总闸 `smoke_mvp_all`）、一次性迁移脚本 |
| `交付物/` | 对外材料，是产出不是输入；查现状别看它，用户点名才改 |

## 改到这些领域前先读

| 要改什么 | 先读 |
|---|---|
| 藏 / 露出原版 Cindy 功能入口 | [`AWB-隐藏清单`](docs/guides/AWB-隐藏清单.md)，改完同步它 |
| 隔离、供给、env 注入、resume、审批、凭证 | [`隔离不变量`](docs/guides/隔离不变量.md)，破坏任一条按 P0 |
| 发版 | [`发版说明`](docs/release/发版说明.md)：打包前所有测试全量跑绿（Server、客户端、lab 验收含周档；桌面验收不用），再写并提交 `CHANGELOG.md` |
| 同步用户使用文档（`docs-site/`，发服务端前） | 仓库 skill [`kwork-user-docs`](.agents/skills/kwork-user-docs/SKILL.md)：理出改哪些页、重截哪些图后直接改，不用等用户确认；截图按 `docs-site/scripts/shots.json` 的配方用脚本截 |
| 编写 / 补全 / 审查客户端公告 | 使用仓库 skill [`kwork-release-notes`](.agents/skills/kwork-release-notes/SKILL.md)，按实际发版边界审查全部提交后写中英文公告 |
| 前端改动出方案、画界面原型、核对界面是否一致 | 涉及前端页面、控件或交互时，在同一条方案回复里直接展示原型图，供用户看图拍板。多个方案分别配图，并标出推荐方案。桌面端按仓库 skill [`kwork-ui-prototype`](.agents/skills/kwork-ui-prototype/SKILL.md) 在真实界面副本上截图，管理端按对应页面出图。说界面「已统一」前先实测。 |
| 接入上游 Cindy | [`Cindy上游接入手册`](docs/guides/Cindy上游接入手册.md)。分完档先交用户逐档拍板（含 A 档），拍板前不开接入分支、不 cherry-pick |
| 桌面起停 | [`开发手册-本地启动`](docs/guides/开发手册-本地启动.md) |
| lab / Server 起停 | [`开发手册-远程测试机`](docs/guides/开发手册-远程测试机.md) |
| 功能做完、上线前的系统测试（建用例库、按轮执行、记缺陷、准出） | [`上线测试流程`](docs/guides/上线测试流程.md)：和验收用例清单分开；用例、缺陷在 ONES，功能点清单和执行记录在 `acceptance/上线测试/<测试名>/` |
| 测试账号 | [`测试环境数据`](docs/guides/测试环境数据.md)，不要去管理端重置密码 |
| 跟进 Multica 新功能 | [`Multica上游跟进手册`](docs/guides/Multica上游跟进手册.md)。只读 Multica 提交找功能点，不引入它的代码；出清单后先交用户逐档拍板 |
| 团队页面里显示人 / 数字员工 / 小队，新加缓存，接口里带别的对象的名字 / 头像 | [`ADR-0030`](docs/adr/0030-团队里的显示快照按id取与display-changed.md)：按 id 从团队字典取，不自建缓存 |
| 数字员工、团队任务协作 | [`CONTEXT.md`](CONTEXT.md)。行为以 Multica 为准，偏离要记 ADR。讨论或回答设计问题前先读 Multica 中文文档（<https://multica.ai/docs/zh>，本地 `.multica-upstream/apps/docs/content/docs/*.zh.mdx`），文档没写清再起 Explore 子 agent 去 `.multica-upstream/` 源码查证，要文件路径 + 行号 + 关键代码；能照抄就照抄，拿不准要不要做的功能 Multica 有就做，只拿和 Multica 不一样的地方问用户 |
| 目标（Team 目标、Solo 会话目标）怎么判达成、何时停 | [`目标达成判定-三家对照`](docs/guides/目标达成判定-三家对照.md)：Cindy、Claude Code、Codex 各自的做法和原文出处 |

## 硬约束

- 每次客户端发版都要打 Windows x64、Linux x64 和 macOS arm64 三套包，统一走 `client/` 的 `bun run release:package`。对应构建环境和成品验收见[发版说明](docs/release/发版说明.md#二客户端打包)
- 控制面新增「整个文件存、整个文件取」的内容（附件、安装包、头像这类），走对象存储 `awb_common/objectstore.py`，不往 `data_dir` 落盘；agent 工作区、凭证、socket 这类要 POSIX 语义的除外，见 [ADR-0027](docs/adr/0027-整文件存储统一走MinIO.md)
- 改 `awb_cp/control_store.py` / `awb_common/store.py` 表结构，同步改 `deploy/production/sql/init-schema-*.sql` 和对应 ALTER
- 动 `server/**` 目录结构后，在 `client/` 里 grep `awb_server`、`awb_cp`、`awb_node`、`awb_common`、`admin-ui`、`server/cli`、`python -m awb`（文档、注释、集成测试会引用，客户端测试发现不了）
- Server 写入 `/data/operators/<user>/`、operator `HOME`、workspace、`state`、`~/.ssh` 时，显式设置 operator 的 UID/GID 和 mode；补一条「root 写入后 operator 可读写」测试，在容器里用 `stat` 验，Claude/cc-mgr 要读的文件从 operator 身份实际读一次
- 改了用户能用的功能或它背后的接口，同步改两处：一是对应的 MCP 工具，包括工具名、参数 schema、描述，以及 `list_tools` 一并下发的规则；二是 `kwork_helper` 给模型讲 Kwork 有什么功能的能力清单 `client/packages/lizi-mcps/src/xdt-helper/capabilities.ts`。功能下线或在产品模式里被藏掉的，两处都删掉。数字员工的团队任务工具在 `server/control-plane/awb_cp/team/tools.py`，跟着团队接口一起改

## 研发工作流

- **Team（默认）**。数字员工按[研发测试说明](docs/guides/研发测试说明.md)接任务，在任务卡回填方案和验证结果，由工作流交接提测、批测和验收。
- **Solo**。在当前会话出方案，经用户批准后实施。日常跑相关静态检查、单测或组件测试，确实需要真实环境或用户明确要求时，才到 227 跑相关端到端用例。按本仓 worktree 规则提交、推送并汇报。
- 两种模式的新增或改动用例按[验收用例清单](acceptance/用例清单.md)入库。收尾写实际验证结果，有新增或变更的验收用例才列编号，未执行的写清阻塞原因和恢复条件。
- 改到 `server/**`（含 admin-ui、`libexec` 脚本）后，收尾写明该功能当前能否在 lab 使用。用户要求马上验时，按[远程测试机手册](docs/guides/开发手册-远程测试机.md#21-端到端验证)部署并核对版本和前置配置。
- 定时和手动验收按[验收轮 Skill](.agents/skills/kwork-acceptance-round/SKILL.md)及[远程测试机手册](docs/guides/开发手册-远程测试机.md)执行。

## 分支

所有开发和发版都在 `main` 上，不再按 Solo / Team 分。任务分支 `task/<name>` 从 `main` 开、合回 `main`，合完即删。

上线测试期间另有测试分支 `test/<测试名>`，修缺陷的任务分支从它开、合回它，再把它合进 `main`；这次上线的包从测试分支打，见[上线测试流程](docs/guides/上线测试流程.md)。

## 两种模式都要考虑

动手时 Team 模式和 Solo 模式一起考虑：改到共用的组件、文案、设置、Server 接口时，查清两种模式各自从哪进、表现会怎么变，方案里写明对两边的影响，验证时两边都过一遍。只对一种模式成立的，在方案里写明另一种为什么不受影响。

## 任务走 worktree

代码在 Linux 开发工作区写。主检出停在 `main` 只做集成，任何会产生 diff 的任务先开 worktree（从 `main` 开）：

```bash
git worktree add -b task/<name> .task-worktrees/<name> main
```

- 不要用 `.kwork-worktrees/`、`.cindy-worktrees/` 和 `kwork/*`：那是产品托管 worktree 的目录和分支前缀，混用就分不清哪些归产品回收
- 新 worktree 自己跑 `cd client && bun run install:deps`，不要软链主检出的 `node_modules`。依赖走内网源 `http://192.0.2.10:4873`（`~/.npmrc`），几秒装完；Linux 上装本机平台的包、跳过 node-pty 编译和 Electron 下载，只能跑类型检查和单测；会加载 `electron` 的单测借主检出的：`ELECTRON_OVERRIDE_DIST_PATH=<主检出>/client/node_modules/electron/dist`
- 收尾：相关单测 + 涉及 package 的 `bun run --filter <包名> --if-present typecheck`（`desktop` 除外，只跑相关单测）→ rebase 到最新的 `main` → 验证 → `git merge --ff-only` 合回 → `git worktree remove` + `git branch -d task/<name>`
- 不用 `merge --squash`；已推到远端的任务分支不 rebase，改用 `git merge`
- 交互式桌面 UI 走查用仓库 skill [`kwork-desktop-drive`](.agents/skills/kwork-desktop-drive/SKILL.md)（`acceptance/desktop/drive.mjs`，Playwright `connectOverCDP` 附着 dev 实例），不用裸 CDP / `cdp-eval.mjs`（见 [ADR-0017](docs/adr/0017-桌面UI走查使用Playwright.md)）

## 在哪跑

三处文件系统不通，一律经 GitLab 同步：

| 地方 | 干什么 | 怎么够到 |
|---|---|---|
| 开发工作区（Linux，本仓所在） | 写代码、commit、push；Python 单测、单文件 / 单包检查 | `Bash` |
| 本机（用户 Windows，`D:\Document\项目管理系统\kwork`） | 更新桌面开发版、查看界面和使用交互式走查 | `host_exec` |
| 远程测试机（`192.0.2.11`） | Docker lab（CP、执行节点、MySQL）、客户端端到端测试、服务端离线包打包 | `kwork_ssh`，主机 `测试服务器01` |

- 服务端离线包统一在 227 的独立发版检出构建，步骤见[发版说明](docs/release/发版说明.md)。
- 开发工作区负责构建客户端，产物经 GitLab 同步到测试服务器。客户端测试环境见[远程测试机手册](docs/guides/开发手册-远程测试机.md#21-端到端验证)。
- desktop 全包 typecheck 峰值 6 GB，多个一起跑会把节点内存和磁盘压垮、所有会话一起断：只在跨 package、动构建 / schema / 协议、发版前跑，同账号自动排队；全量单测同样只在这些时候跑
- 开发工作区默认跑相关 Server 测试：`cd server && python -m pytest -q -p no:cacheprovider tests/<相关文件>`。连库用例借 227 的测试 MySQL，需要 root 的相关用例在 227 容器补跑。涉及服务端目录结构、共用基建、测试基建、schema 或协议时跑服务端全量。发版服务端全量统一在 227 跑，见[发版说明](docs/release/发版说明.md#在-227-跑服务端全量)。
- 仓库 hook（`.claude/hooks/heavy_test_guard.py`）会拦下 Claude 会话里的全量 pytest、客户端全仓单测、desktop 全包 / 不带 `--filter` 的 typecheck、周档和整套桌面用例；属于上面列的场景时，在命令里加 `ALLOW_FULL=1` 放行，并在汇报里写明理由

### 同步到本机

本节用于同步本机开发版供用户查看。push 后用 `host_exec`（`cwd` 为 `D:\Document\项目管理系统\kwork`）把本机检出 pull 到最新的 `main`，命令见[本地启动手册第 0 节](docs/guides/开发手册-本地启动.md#0-拉代码并判断改动面)。

- 只改了界面层（`client/apps/desktop/src/renderer/**`，含 i18n 文案）时，push 后直接经 dev 锁 pull，不等用户开口：`Kwork-dev` 跑在 Vite 开发模式，文件一变就热替换，命令见[本地启动手册 2.3](docs/guides/开发手册-本地启动.md#23-只改界面层热替换)。收尾汇报第一句写「本机 dev 已热替换，直接看」
- exit 75 是本机 dev 锁被占用，过一会儿再来，不抢
- 需要在本机交互走查且改了 main / preload 时，按下文「手动重启」。Server 改动在 227 重建 lab。

### 手动重启

本机重启用于开发版走查。客户端端到端验证走测试服务器。

- **客户端**（改了 main / preload、`client/packages/**` 里 main 侧的代码，或热替换后界面没变、白屏）：用 `host_exec`（`shell: 'gitbash'`）跑[本地启动手册 2.1](docs/guides/开发手册-本地启动.md#21-启动) 的包装命令，等日志出现 `registering maker:* IPC handlers` 再让用户验收
- 不要直接跑 `bun run --filter desktop dev`；不要杀 `Kwork.exe`（用户在用的发行版，也是 `host_exec` 的通道）
- 要复现生产链路时用 `devtest` 账号、只开新会话
- **Server / admin-ui**：镜像打包，restart 不生效。用 `kwork_ssh` 在远程测试机跑 `ACC_LOCK_OWNER="<会话标题>" sh ~/kwork-lab/repo/acceptance/ci/lab_deploy.sh`（需要端到端验证时传相关用例）。不要直接 `up --build`，它不抢 lab 锁，会把别人正在跑的用例打断

## 查 Cindy 原版

| 目录 | 指向 | 用途 |
|---|---|---|
| `.cindy-upstream/latest` | `ceb6e01d07`（`v0.1.144`） | 默认查这里 |
| `.cindy-upstream/base` | `764d0b942`（fork 点） | 判断是我们改的还是上游本来如此 |

上游仓根对应本仓 `client/`。回答时写清参照的版本。两个目录只读，里面的 `CLAUDE.md` / `AGENTS.md` 不适用于本仓；`client/AGENTS.md` 也是上游的，其中「Git 与交付」（PR-first、DCO 签名）不适用。更新 `latest` 的步骤见上游接入手册。

## AWB 会话

**AWB 会话对应上游的「本地会话」。** agent、工作区、附件、`.claude/` `.codex/` `.agents/` 都在 Server，桌面只是 UI；`remoteHostId === 'awb'` 只是传输标识。

- 上游给 remote host（SSH）加的限制默认不搬到 AWB，先问「上游本地会不会这样」
- 产品模式只有 AWB / SSH 两种项目。`file-browser` 里本机磁盘 + 打包 `rg` 那一路是上游死代码；选本机文件夹只是 zip 上传成 AWB 工作区
- 本机文件先上传到工作区 `uploads/`，之后按 Server 本地文件对待
- 模型来自 Server catalog，按引擎分桶；不要用本机供应商空目录挡发送 / 选模型
- 切模型落 sessions 表（AWB 会话的渲染进程只写库、不调 `maker.setModel`）。两个引擎一样：进程常驻在 Server、模型启动时定，不热切；发送前对账表里模型与活会话的模型（`main/awb/sessionModelStale.ts`，在 `makerSendTransaction.ts`），不一致就软关本会话，本次发送落到 lazy-create 按新模型 fresh 重起并 resume。Claude 另有两道：device-link 控制端走 `maker.setModel` 时空闲就关、在跑就等 turn 结束再关（`runtimeSetModel.ts`）；桌面重启后接回旧进程前，`awb-cc.ts` 拿启动模型记录对比，不一致就强制 fresh
- 切权限：有 live Session 走 `maker.setPermissionMode`，否则只落库。两个引擎的权限档不同
- lab 里决定引擎认证的是 `AWB_ENGINE_AUTH_MODE`

### 两个引擎都要改

Claude Code 和 Codex 一起做，不接受「Codex 以后补」；某侧确实不适用，在方案里写明原因。

- 名字不带引擎的函数、RPC、表、目录、文案，必须对两个引擎都成立。常见错法：写死 `'claude-code'` / `engine='claude'` / `agentKind: 'cc'`、只扫 `.claude/`、只 unset `ANTHROPIC_*`
- 引擎参数必填，不写 `?? 'claude-code'` 兜底
- 反向也查：Codex 侧有些做得更细（per-operator 出口 proxy、桥上行目录越界校验），Claude 侧要补齐
- 同一段算法不写两遍，抽引擎中立的一份

### SSH 项目也要覆盖

`ssh://host/dir` 项目的 agent 同样跑在 Server 的 scratch 工作区，只是多用 `kwork_ssh` 操作远程机。只在 AWB 会话上验过不算验完。

- 判定用 `isAwbBackedSession`（`shared/awbProfile.ts`），不写 `remoteHostId === 'awb'`
- 路径前缀判断 `awb://` 和 `ssh://` 同时列上；`ssh://` 落工作区按 `awbAttachmentWorkdir` 的口径转成 scratch 工作区
- 接不了 SSH 项目的能力（如脚本模式的自动化任务）在入口报错，说清原因和用户能怎么办
- 新增前缀判断或 SSH 门禁，测试同时覆盖 `awb://` 和 `ssh://`
