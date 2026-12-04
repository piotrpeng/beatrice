<!-- Modified by the Kwork project. -->
# Desktop 开发、启动与验证

> **读取时机**：安装、启动、重启、调试或验证 `apps/desktop` 及其共享 packages 时

本文是 Desktop 开发命令及其使用条件的权威说明；可执行脚本以当前 checkout 的根
`package.json` 与 `apps/desktop/package.json` 为代码事实源。

## Agent 启动入口

只为检查界面改动（样式、布局、文案、深浅色、多语言）时不必启动 Desktop，先用下文
「单页 UI 快速验证」；需要真实 IPC、登录、数据库或 AWB 会话行为时再按本节启动。
需要完整主界面但不想登录或碰真实数据时，加 `--mock --isolated=ui-mock` 用免登录的模拟数据启动，见
[UI 模拟数据](ui-mock-data.md)。

Agent 启动 Desktop 只使用仓库根的安全包装命令，并显式选择目标区域：

```bash
bun run restart:desktop:remote --region=global --isolated=dev
bun run restart:desktop:remote --region=cn --isolated=dev
```

`--isolated=dev` 是日常开发的固定 profile，所有区域都落到 `<appData>/Kwork-dev`；同一任务重启必须复用它。

Desktop 连接的是你自己的 Cindy 云端账号（remote）。这与登录页中免 Cindy 账号的
「跳过登录」（应用内显示为「未登录」，无需账号即可使用本机 agent；代码内部标识仍为
`local` mode）不是同一个概念。Agent 不得自行改用
`bun run dev:desktop` 或 `bun run dev:desktop:remote` 绕过包装脚本。

所有 checkout 共用唯一的 `<appData>/Kwork-dev`。Desktop dev 是共享独占资源：启动前若
发现其他 worktree 会话正在使用它，不得停止对方实例，也不得改 profile 名绕过；等待对方
结束或由用户协调后再启动。如果脚本因为当前 Agent 运行在 Cindy 内部而拒绝重启，或因目标
userData 被其他 checkout 占用而中止，应把提示交给用户。

## 可选启动参数

两个 restart 命令都支持下列参数；**用户没提就不要主动加**（不带 = 共库 + 正常调度）。
这些参数只对 dev 生效，不影响用户机器上的正式版。

- `--region=cn|global`（默认 `global`）：切换构建身份与仓内端点清单；中国大陆版
  必须显式传 `--region=cn`，读取 `config/endpoint.json`。
- `--isolated=dev`：使用固定的开发 userData，数据库、登录态、会话、定时任务与设备身份都与
  正式版彻底隔离，目录始终是 `<appData>/Kwork-dev`。Agent 启动 Desktop 只允许传这个值，
  不得使用其它名字派生新 profile。用户说「独立数据库／隔离数据／沙箱启动／不要动正式版数据」
  时也复用这一套。**未合入主干的 migration 必须在 `--isolated=dev` 里跑，不得连正式 userData**
  （见 [`database-and-migrations.md`](database-and-migrations.md)）。沙箱（及任何 dev
  userData 覆写）内不触发首登旧数据迁移（mToc）：不探测老目录、不弹确认窗、不把正式
  数据复制进沙箱。**`--isolated` 不得落在任一正式 profile 上**：显式 `XDT_USER_DATA_DIR`
  若指向 CN / Global / Dev 任一正式目录（不限当前构建区域），启动器与主进程都 fail closed。isolated 会换独立 deviceId，
  正式目录里的 refresh token 属于正式版设备，叠在一起必然 `DEVICE_MISMATCH`，再删盘会
  把正式版踢下线（2026-08-16）。
- `--mock`：免登录的 UI 模拟数据，必须带一个自己的命名沙箱（`--isolated=ui-mock`）；裸
  `--isolated`、`--isolated=dev`（日常 Kwork-dev）和 `--preserve-running` 直接拒绝。首次启动
  直接进入「未登录」模式并写入模拟任务，细节见 [UI 模拟数据](ui-mock-data.md)。
- `--passive`：定时任务被动模式，本实例不自动触发 schedule。多开导致定时任务重复、
  需要让位给 primary 时用。它可以和 `--isolated` 组合（隔离沙箱只看 UI、不跑定时任务
  是合法的）。**共库只读契约不是这个旗标本身**，而是解析后的正式 profile + passive
  才落地。共享正式 profile 的 passive 实例对
  userData 布局保持只读：不执行 owner-namespace 迁移（claim 推迟到下次独占启动），
  legacy 数据导入（`hasLegacyOwnerNamespaceClaim` 门控的 secret／IM／brain 搬账）
  一并等待。非 passive 实例执行该迁移前也会先查 `.dev-instances` 实例注册表
  （dev 与 packaged 实例都登记——dev 与正式版共库双开受支持），发现其它存活实例
  共享同一 userData 时同样推迟——搬家式迁移必须独占 userData 才能执行，否则会打断
  还在运行的旧版本实例（2026-07-23 slack-hook.json／网关凭证被搬走事故）。
  **auth 凭证同属这条契约**：passive 共享实例不得**删除、作废或消费**整机共享的 auth
  持久状态——磁盘 refresh token、服务端 device token（调登出会连坐作废 primary 的
  那份）、relogin marker（一次性，被消费掉 primary 就再也看不到）、canary flag、账号
  删除 receipt。它的「退出登录」只清本进程内存态（`authManager.ts` 的
  `isPassiveSharedUserDataInstance`）。代价是同机两个实例的登录态可能不一致，这是有意
  的：passive 无权代表整机登出（2026-07-27 事故：MIGRATE_FAILED 的 passive 实例在
  fatal 界面点「返回登录」，删掉整机 refresh token，primary 在 19／46 分钟后的续期周期
  被强制重登）。
  约束的是破坏性动作，**不是写入本身**：passive 照常排续期 timer，轮换后正常写回新的
  refresh token——那写入的是有效凭证，primary 侧由 replacement-retry 消化。反过来让
  passive 停止续期，会使它的 access token 过期后再无替换途径（primary 的续期只更新磁盘
  token，不更新 passive 进程的内存态，而直接走 `apiFetch` 的路径没有 401 refresh/retry）。
- `--preserve-running`：启动编排，不是运行期模式。默认 restart 本来就不会关正式版和
  其它 worktree，只替换**当前 checkout** 的旧 dev；本旗标连这份旧 dev 也保留，再并排
  开一个共库预览，并强制 `--passive`。启动前必须由 `.dev-instances` 存活记录证明已运行
  实例与目标区域一致，旧记录没有 region 或跨区域都会 fail closed。仅供能证明实例归属的
  上层编排，或用户明确「不要关当前实例／不要重新登录」时用。仅支持 remote。禁止与
  `--isolated` 或环境里的 `XDT_ISOLATED=1` 组合。共享实例若只发现没有 realm 的旧版裸
  refresh token，也不得猜区域迁移或轮换，保持本进程登出，交给同区域独占实例完成凭证迁移。

已手动设 `XDT_USER_DATA_DIR` 时尊重用户值，不覆盖，也不探测或迁移正式区域目录。
唯一例外：`--isolated` / `XDT_ISOLATED=1` 把该目录指到正式 profile 时直接拒绝启动。

正式版目录保持历史兼容：CN → `Kwork`，Global → `KworkGlobal`，不在启动时跨区域搬迁用户数据。
非隔离 dev 也使用当前区域对应的正式 profile；隔离 dev 统一使用 `Kwork-dev`，不随区域变化。
**dev writer 不得把正式 profile 升到当前 checkout 比安装版更新的 schema**：有 pending
migration 就拒绝启动，改用 `--isolated=dev`。`--preserve-running` / 共库 passive 仍只读。
跨区域共享、登录态迁移或旧版本回滚应使用显式隔离目录，避免不同构建误用同一 profile。

### 并行 worktree 的桌面验证

代码编辑、L0 与 L1 可以在多个 worktree 中并行；Desktop dev 与 L4 不能并行多开。所有任务
固定复用 `--isolated=dev` 和 `<appData>/Kwork-dev`，一次只验证一份已合入主检出的代码。
发现其他会话正在使用这套 profile 时，等待或协调，不停止对方实例，不创建命名 profile。

配套护栏与工具：

- **userData 冲突门**：`Kwork-dev` 已被其他 checkout 的 dev 实例占用时，restart 会在杀
  任何进程之前中止并列出占用进程——不代杀、不共库。等待占用者结束，或由用户协调后重试；
  禁止换一个沙箱名字。检测靠 helper 进程命令行上的
  `--user-data-dir`，对方实例刚启动还没起 helper 时可能漏检，属尽力而为。
- **CDP 端口**：共享 dev 使用固定端口 9222；不要为并行实例另设端口，因为并行 Desktop dev
  本身不允许。
- 同一 checkout 内仍是单实例语义：restart 会替换本 checkout 上一个实例（不论沙箱
  名字），一个 worktree 同时只跑一份 dev。
- 共享 userData 的并行（`--preserve-running` 被动预览）语义不变：不停任何实例、强制
  passive、禁止与 `--isolated` 组合，仅供能证明实例归属的上层编排使用。

Agent 自身仍只走 restart 命令，不直接调 human-only 的 `dev:desktop*`。需要共享正式 userData
多开时，非 primary 实例用 `--passive` 让出定时任务调度（见上）；这不改变隔离开发版只用
`Kwork-dev` 且串行验证的约束。

### 开发深链与系统关联

未打包的 Desktop（`app.isPackaged === false`）不注册 `cindy://` 或历史
`xdt-maker://` 的 OS 默认处理程序，也不改写 Windows 协议显示名。这与区域、
`--isolated`、`--shared`、`--passive` 以及 `process.defaultApp` 是否存在无关。
隔离 userData 不能隔离系统 URL 关联；临时 checkout 退出或删除后，系统关联仍会保留。

macOS 的 `setAsDefaultProtocolClient` 不保存 `path` / `args`（这两个参数仅适用于
Windows）。把默认处理程序设为 stock `Electron.app` 后，冷启动它没有项目入口，可能
只显示 Electron 欢迎页。Windows 虽能保存入口命令，也不能让临时 checkout 接管正式链接。
不在退出时调用 `removeAsDefaultProtocolClient` 来“恢复”：该 API 只移除当前默认处理程序，
不承诺还原之前的应用，异常退出也不会执行清理。参见
[Electron 协议注册 API](https://www.electronjs.org/docs/latest/api/app#appsetasdefaultprotocolclientprotocol-path-args)。

开发验证分两层：

- URL / argv 解析、登录前 pending 和导航分发继续使用既有入口；本次只跳过 OS 注册，
  `open-url`、`second-instance` 和冷启动 argv 接收不变。用现有深链定向测试验证这些行为。
- 浏览器点击、冷启动和运行中唤起须用 packaged macOS / Windows 验证。运行 dev 时直接
  点击系统链接仍交给原有安装版，不能把它当作当前 checkout 的验收。

已被旧开发版覆盖关联时，先正常关闭那份旧 dev。保存正式版中的工作后，从安装位置
（macOS 通常为 `/Applications/Cindy.app`，按实际区域/版本选择）正常退出并重新启动
对应的打包版，再重试链接；打包版启动会重新注册其协议。仅切换到已经运行的窗口不会
重新执行注册。Windows 若仍未恢复，在系统“默认应用”中检查这两个协议的目标应用。
不要批量注销所有 Electron 应用、删除用户 profile 或重置整个 LaunchServices 数据库。

实现与回归见 [deepLink.ts](../../apps/desktop/src/main/deepLink.ts) 和
[deepLink.test.ts](../../apps/desktop/src/main/__tests__/deepLink.test.ts)。该修复防止新的
开发实例覆盖关联，不会扫描或自动修复旧 checkout 留下的系统记录。

### 使用统计（TapDB）在 dev 下不上报

dev 构建**默认不初始化 TapDB**，与用户是否同意《隐私政策》、统计开关是否打开无关。闸在
main 侧 `analytics-settings-store.ts` 的 `isReportingBuild()`（`app.isPackaged !== true`
默认关），renderer 只消费 `allowed` 这个结论。

原因：TapDB Web SDK 的设备身份（`device_id`）写在 renderer 的 localStorage 里，而
localStorage 按 **origin + userData 目录** 分家——dev 的 renderer 从
`http://localhost:<vite 端口>` 加载，另造 userData 会生成另一份设备身份。于是一个开发者一天
能凭空造出几十台「新增设备」，
把线上新增设备／转化率／次日留存全部带偏（2026-07-26 复盘：某地区单人一天 78 台设备、
新增账号 1、次日留存 2.6%）。dev 与 release 目前共用同一个 TapDB appId，只能在闸上区分。

要验证上报链路本身时，手动设 `XDT_TAPDB_DEV=1` 放行（严格等于 `1`，其它值一律视为关）。
**这会把 dev 数据打进线上 app，用完即撤，不要写进任何脚本或 `.env`。**

## 何时需要重启

- 修改 main、preload、MCP、原生依赖或 package 运行时代码后需要重启。
- 只修改 renderer 时优先使用现有实例的热更新，不重复重启。
- 不确定运行实例来自哪个 checkout 时，先运行 `bun run desktop:whoami -- --all` 核对。

## 内存排查

main 日志里 scope 为 `memory-usage` 的行是各进程内存采样（正式版每 10 分钟一次，dev 每 30 秒
一次；实现见 `src/main/process-monitor/memory-log.ts`）：`main{...}` 是主进程
`process.memoryUsage()` 细分，后面按进程类型分组列出 `app.getAppMetrics()` 的常驻内存，
组内从大到小，单位 MB。排查「越用越卡」时，先按启动分段看 `Browser`（主进程）和最大的
`Tab`（主界面）每小时涨多少：持续上涨、重启才回落就是泄漏；再看 `heapUsed` 与 `external` /
`arrayBuffers` 谁在涨，区分 JS 对象和 Buffer。该 scope 只写进程类型与数字，已精确放行进
日志上报，不要往这行里加标题、服务名、pid 或路径。

`getAppMetrics()` 的 GPU 数字不含 IOSurface 等显存，macOS 上要看 GPU 进程真实占用用
`footprint -p <pid>`。

确认主进程在涨、要找是谁在涨时，在开发版日志目录的 `log-config.json` 写
`"mainHeapSampling": true`（与 `level` 并列），重启后主进程常驻 V8 采样式堆分析（实现见
`src/main/process-monitor/heap-sampling.ts`），每 30 分钟写一份到 `logs/heap-sampling/`，
保留最近 48 份：`.heapprofile` 可在 Chrome DevTools 的 Memory 面板载入，`.summary.txt` 按
「最近一帧应用代码」和「分配帧」两种口径列出仍存活的采样内存。对比前后几份摘要，持续
变大的那几行就是泄漏点。不要在用户正在用的 GB 级主进程上拍完整堆快照：会冻结一两分钟
并额外占用同等内存。正式版不读这个开关。

## 分层验证

本节指导**开发过程中的增量验证**；提交（commit／PR）前的强制门禁以
`development-workflow.md` 的「提交前测试门禁」为准（仓库根 `bun run test:unit` 与相关
package 的 typecheck 全部通过）。开发过程中根据实际改动选择最小但充分的检查：

```bash
bun run --filter desktop typecheck
bun run --filter desktop lint
bun run --cwd apps/desktop vitest run <测试文件路径>
bun run --filter desktop test
bun run --filter desktop build
bun run test:unit
```

- 改 TypeScript 至少运行相关类型检查和定向测试。
- 跨模块、共享 package、构建链或广泛重构再扩大到 Desktop 全量测试、构建或根级单测。
- 发布产物只走根 `bun run release:package`，产出 `out/Kwork-win32-x64` 与官方 NSIS
  安装包（见 [`发版说明.md`](../../../docs/release/发版说明.md)）。上面的 build 是开发期
  直接跑 Forge 构建链，不做版本化归集。
- 调整 Desktop Vitest worker 或测试分池前，先读取
  [`desktop-unit-test-performance.md`](desktop-unit-test-performance.md)，并用其中的
  benchmark 在相同测试范围下做前后对比。
- 数据库 migration、协议、更新器、权限与用户数据另有高风险专项规则；命中时先读取
  对应规则，不以本页命令替代专项验证。
- 记录实际执行和结果；未执行的高相关检查必须说明原因。

## 单页 UI 快速验证

`bun run ui:check` 只编译被改的真实 renderer 组件，在一个隔离的 Electron 窗口（与 Kwork
同一 Chromium）里按「场景 × 主题 × 语言 × 窗口尺寸」逐个截图、做通用检查后退出，不加载 main、
登录、数据库或 Agent。它要开 Electron 窗口，只在本机 Windows 检出上跑（开发工作区没有显示器）。

```bash
bun run ui:check --entry tmp/<名>.tsx --theme all
bun run ui:check --changed --theme all
bun run ui:check --list
bun run ui:preview --entry tmp/<名>.tsx
bun run ui:check:selftest
```

- 本仓 `scripts/fixtures/` 下还没有注册页面，先用 `--entry` 临时挂载被改组件；会反复回归的组件
  在 `scripts/fixtures/<名>/ui-page.mjs` 注册页面。
- `--changed` 按本分支改动选出加载了这些文件的页面；输出里 `UNCOVERED` 的文件**没有被验证**。
- 报告首行 `UI_CHECK passed|failed`，`overview.png` 是截图总览，失败原因、宿主缺失接口和被替换的
  模块写在 `summary.json`。读 overview 判断视觉效果，不靠“命令通过”下结论。
- 场景数据、宿主模拟、多语言和对比模式的写法见
  [单页验证说明](../../apps/desktop/scripts/ui-page/README.md)。
- `ui:check` 只说明列出的场景在真实组件上渲染正确；main、preload、IPC、登录、发送、AWB 会话、
  窗口生命周期不在覆盖范围，交互走查仍按 ADR-0017 用 Playwright `connectOverCDP` 附着 dev 实例。
- 任务列表、任务页、侧栏这类要完整主界面的检查，用 `--mock --isolated=ui-mock` 起免登录模拟数据（见
  [UI 模拟数据](ui-mock-data.md)）。

## Windows 安装目录与授权

NSIS 安装器保留当前用户／所有用户两种范围。普通用户可写的目录无需提权；选择受保护的
目录时，在替换文件和卸载旧版之前探测写权限，仅遇到 Windows `ACCESS_DENIED` 才通过
现有 UAC broker 请求授权。取消授权保留目录选择；文件占用、无效路径等错误提示换目录
或处理占用，不反复申请管理员权限。静默安装同样在卸载旧版之前检查目录。

同账号提权保留原目录和安装范围。当前用户安装若通过另一个管理员账号授权，则停止该次
提权安装，提示选择当前账号可写的目录，或返回选择为所有用户安装；不得把当前用户安装
悄悄登记到管理员账号名下。此改动不调整 Kwork 运行时的权限、用户数据目录或更新器。

实现使用 `resources/installer-directory.nsh` 的目录页和预检查，
`forge.config.ts` 因此关闭上游自带目录页，由 `customPageAfterChangeDir` 插入同款原生页。
不要单独打开上游 `allowToChangeInstallationDirectory`，否则会重复插入页面。

在 Windows 显式运行原生验证（临时目录内编译，不安装 Kwork）：

```bash
node apps/desktop/scripts/check-windows-installer.mjs
cd apps/desktop && bunx vitest run scripts/installer-directory-messages.test.mjs
```

前者编译真实安装器／卸载器，并实跑 Win32 文件访问与账号 SID 探测；UAC 返回值由测试
替身提供，覆盖取消、子进程退出和账号／范围恢复。它不能代替真实 UAC 交互验收。发布前
还需在普通权限 Windows 环境走查：默认目录、自定义受保护目录、允许／取消授权、使用
另一管理员账号、旧版覆盖安装，以及静默安装失败时旧版仍在。原生对话框的 Light／Dark
外观由 Windows 提供，自动测试不代表两种模式已完成目检。
