<!-- Modified by the Kwork project. -->
# 凭证与本地存储安全

> **状态**：权威开发规则（authoritative）
> **读取时机**：修改凭证或授权信息处理、文件落盘位置、用户持久数据、临时文件、
> 测试目录或运行时生成物之前

本文约束 Desktop、Mobile、共享 package、脚本和测试中的本地文件写入。数据库 migration
另见 [`database-and-migrations.md`](database-and-migrations.md)，Renderer 与 IPC 边界另见
[`electron-security-and-process-boundaries.md`](electron-security-and-process-boundaries.md)。

> **增量适用原则**：本规则约束新增和正在修改的代码，不要求为统一目录结构专项迁移
> 存量数据。存量凭证或用户数据迁移必须单独设计兼容、回滚和验证方案。

## 凭证不入仓

- 用户凭证、OAuth 授权、API key、访问令牌、刷新令牌、私钥和 Agent 授权文件不得以
  复制、链接、fixture、日志或生成物等形式进入仓库工作区或任何可能被 Git 跟踪的路径。
- `.gitignore` 只是误操作兜底，不是凭证存储方案。发现凭证曾进入 Git 历史时，应立即
  停止传播并通知用户作废凭证；删除工作区文件不能撤销泄露。
- 运行时需要持久化秘密时，复用现有 Main／宿主管理的 credential store 或 Electron
  `safeStorage` 边界。不要新增自定义明文凭证文件，也不要把秘密下放给 Renderer、插件
  或不受信任页面。
- access token 等只需短期使用的秘密优先保留在内存中。日志、错误、遥测和调试输出不得
  包含凭证明文、完整鉴权头或可直接复用的授权材料。
- 测试只使用明显无效的假凭证，不读取或复制开发者真实的 `HOME`、Agent home、
  Electron userData 或系统凭证目录。

## 隔离 dev 沙箱的身份标记

- 显式隔离的 dev 沙箱（`--isolated` / `XDT_ISOLATED=1`）在首启（profile 为空）时
  选定独立的应用身份，并把身份写入 profile 根的 `keychain-identity` 标记文件、
  跨重启粘住（见 `apps/desktop/src/main/devKeychainName.ts`；身份不能用「目录是否
  为空」做持续判据）。开发 profile 固定为 `Kwork-dev`，所有 worktree 共用这一套；不得
  派生 `Kwork-dev-<任务名>`。旧 checkout 可能不认识
  身份标记，禁止显式指向这些目录，否则同一 profile 会被两种钥匙串身份轮流打开、
  互毁密文。裸设 `XDT_USER_DATA_DIR` 只表达目录覆写，不表达隔离意图；但目录已带
  标记时必须依标记运行，标记不可读或内容不可识别时拒绝启动。可信派生目录已有数据
  但缺少标记时同样拒绝启动，防旧 `Kwork-dev` 静默共用正式钥匙串；只有裸自定义目录
  保留观察兼容，空 profile 的身份仍通过标记原子认领。
- 身份与 userData profile 的存量密文一一绑定：**不得**在共享既有 profile 的进程里
  改应用名——改名后新写入的密文对共用该 profile 的其它身份不可解，双向串坏。
  改动身份属存量凭证迁移，按上方增量适用原则必须单独设计兼容/回滚/验证方案。

## 路径与生命周期

| 数据性质 | 正确位置 |
|---|---|
| Cindy 管理的持久数据 | Desktop 使用 `app.getPath('userData')`，共享 package 由宿主注入等价根目录 |
| 浏览器用户配方 | `userData/browser-recipes/<site>/recipes/<id 的 SHA-256>.json`，每站多个流程，原子替换；兼容旧 `recipe.json`，新文件优先。只保存配方定义及 active/suspended 状态，不保存试跑的 inputs/页面返回值；禁止写入凭据，业务变动值用 inputs。试跑凭证与单轮修复预算只在 MCP 会话内存中，暂停状态跨重启保留。 |
| 可丢弃的临时数据 | `app.getPath('temp')` 或 `os.tmpdir()` 下的任务专属目录 |
| 测试生成物 | `os.tmpdir()` 下通过 `mkdtemp` 创建的独立目录，并在测试结束时清理 |
| 用户明确导出的文件 | 用户选择或任务明确指定的目标路径 |

- 禁止把 `process.cwd()`、仓库根或源码目录作为 userData、凭证目录或临时目录的默认回退。
  特别不要写 `process.env.TEMP ?? process.cwd()` 一类跨平台会落入仓库的逻辑。
- 使用 `path.join`、`path.resolve` 和现有路径策略，不硬编码平台分隔符，不手拼 `~`、
  `%APPDATA%` 等平台目录。
- 共享 package 不直接依赖 Electron 来猜宿主目录；由 Desktop 或测试显式注入路径。
- 新模块不得在 import 时创建目录、写文件或复制授权材料。文件系统副作用应在显式初始化
  或用户动作中发生，便于控制路径、失败语义和清理。
- `Kwork-dev` 是唯一开发 profile，所有 worktree 共用；桌面 dev / L4 必须串行，不得另造任务期 profile。profile 迁移必须在 dev 实例退出后整体 rename，不得散拷数据库、单独遗漏 `-wal` / `-shm`，也不得重写 `keychain-identity`。
- 浏览器适配器的输入由实际调用任务的宿主文件代理打开，复核普通文件、大小和 bigint
  dev/ino 后，同一描述符用于读取和元数据检查；复制或外部转换器使用批准字节的调用内副本，
  不重开源路径。Desktop 不给适配器授予基于路径字符串的任务文件输出能力：已校验路径
  不能保证后续写入不跟随被替换的链接。直接落盘命令暂缓，生成返回链接、网页读取返回正文，
  需要保存时使用既有宿主文件工具。SSH 无本地根时拒绝读取，不使用控制端 cwd。诊断截图、跟踪、Cookie
  交接与媒体转换复用每次调用的唯一临时目录，调用结束时清理，不作为持久成果。
  实现见 `packages/opencli-vendor/cindy/host.ts` 与
  `apps/desktop/src/main/mcp-integrations/browser-backend/rsb-webview-upload-policy.ts`；
  回归见对应上传策略测试和 `packages/lizi-mcps/src/browser/opencli-recipes.test.ts`。

## Review 清单

1. 写入目标是否可能位于仓库、当前工作目录或被 Git 跟踪的路径？
2. 是否把真实凭证带入了测试、fixture、日志、错误或 Renderer？
3. 持久数据、临时数据和用户导出是否选择了正确的生命周期与目录？
4. 路径回退在 Windows 上是否不会落入工作区？
5. package 是否由宿主注入路径，且初始化没有隐式写盘副作用？
6. 失败、取消和测试结束后，临时数据是否能安全清理？

命中凭证进入仓库或不受信任边界的改动必须阻断。验证命令按
[`desktop-development.md`](desktop-development.md) 选择，并为路径回退、清理和秘密不外泄补
定向测试。
