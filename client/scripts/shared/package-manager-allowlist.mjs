/**
 * 本仓 JS/TS 包管理只有 bun。这份清单是**唯一**记录「哪些地方还允许出现
 * npm / pnpm / npx / corepack」的出处，每条都必须带理由。
 *
 * 判据只有一条：**这段文本会不会驱动本仓的安装 / 构建 / 测试 / 打包链？**
 *   - 会 → 不是例外，必须先改成 bun（或直接从本仓链路里拿掉）
 *   - 不会 → 进这份清单，写清为什么
 *
 * 清单只管「真的在调用包管理器」的形态（`npm install`、`pnpm test`、
 * `npx <bin>`、`pnpm sync:x`、`pnpm --filter`、`corepack enable`）。
 * 把 npm 当生态名词的散文（"npm runner"、"npm 生态"、"npm registry"、
 * 许可文本里的 "npm package"）不在此列，也不需要登记。
 *
 * 门禁在 `scripts/__tests__/windows-bun-contract.test.mjs`：全仓扫描，
 * 命中而未登记 → 红；登记了却一条都命中不到（清单腐烂）→ 也红。
 */

/** @typedef {{ pattern: string, reason: string }} PackageManagerException */

const EXTERNAL_TARGET_INSTALL =
  "在**用户自己的机器 / 工作区**上装依赖（AWB 与 SSH 项目都算），装在别人的项目里，与本仓包管理链无关";

const COMMAND_RECOGNITION =
  "识别 agent / 用户跑了哪条命令（意图分类、工具调用人话标签、评测语料）；必须认得出 pnpm/npm，否则显示与分类会错，与本仓用哪个包管理器无关";

const SECURITY_RULE_TEXT =
  "安全规则原文：明确**禁止**生成物执行 npm install / npx —— 是约束文案，不是调用";

const GENERIC_PROJECT_DETECTION =
  "面向**任意第三方仓库**的通用探测 / 忽略清单（pnpm 用户的项目也存在），不是本仓的包管理配置";

/** @type {PackageManagerException[]} */
export const PACKAGE_MANAGER_ALLOWLIST = [
  // ── 测试夹具：命令字符串喂给解析 / 展示逻辑，不执行 ──────────────────────
  {
    pattern: "**/__tests__/**",
    reason: `测试夹具里的命令字符串，喂给 ${COMMAND_RECOGNITION}`,
  },
  {
    pattern: "**/*.test.ts",
    reason: `测试夹具里的命令字符串，喂给 ${COMMAND_RECOGNITION}`,
  },
  {
    pattern: "**/*.test.tsx",
    reason: `测试夹具里的命令字符串，喂给 ${COMMAND_RECOGNITION}`,
  },

  // ── 识别命令 / 解析 shell 的生产代码 ────────────────────────────────────
  {
    pattern: "client/packages/maker-shared/src/commandIntent.ts",
    reason: COMMAND_RECOGNITION,
  },
  {
    pattern: "client/packages/maker-shared/src/fixtures.ts",
    reason: COMMAND_RECOGNITION,
  },
  {
    pattern: "client/apps/desktop/src/main/agent-island/toolDetail.ts",
    reason: COMMAND_RECOGNITION,
  },
  {
    pattern: "client/packages/maker-core/src/agents/shared/auto-review.ts",
    reason: COMMAND_RECOGNITION,
  },
  {
    pattern: "client/apps/desktop/src/renderer/lib/localPathResolver.ts",
    reason: "注释：列出**不该**被当成路径解析的片段，npm run build 是反例之一",
  },

  // ── 装到用户环境（外部目标）────────────────────────────────────────────
  {
    pattern: "client/packages/lizi-mcps/src/lsp/installer/npm-installer.ts",
    reason: EXTERNAL_TARGET_INSTALL,
  },
  {
    pattern: "client/packages/maker-remote-ssh/src/**",
    reason: EXTERNAL_TARGET_INSTALL,
  },
  {
    pattern: "client/apps/desktop/src/main/remote-ssh/cc-manager-install.ts",
    reason: EXTERNAL_TARGET_INSTALL,
  },
  {
    pattern: "client/packages/maker-cc-manager/src/protocol.ts",
    reason: EXTERNAL_TARGET_INSTALL,
  },
  {
    pattern: "client/packages/maker-kwork-ssh/src/ssh2/pool.ts",
    reason: "注释：说明远端命令去重的幂等性，举例用户会在那台机器上跑什么",
  },

  // ── 安全规则 / 禁令文案 ────────────────────────────────────────────────
  { pattern: "client/apps/desktop/src/main/kwork-brain/forge.ts", reason: SECURITY_RULE_TEXT },
  { pattern: "client/packages/cindy-tools/src/ghost/mcpServer.ts", reason: SECURITY_RULE_TEXT },
  {
    pattern: "client/docs/dev-rules/engineering-conventions.md",
    reason: "规则正文：讲「不许写这些命令」时必须把命令写出来当反例，否则规则读不懂",
  },

  // ── 明确保留 / 不可改 ──────────────────────────────────────────────────
  {
    pattern: "client/scripts/shared/package-manager-allowlist.mjs",
    reason: "这份清单自己：讲清「什么算调用形态」必须把 `npm install`、`pnpm sync:x` 等原文列出来",
  },
  {
    pattern: "deploy/docker/Dockerfile",
    reason:
      "Linux Server 镜像（不在退役范围）：node 基础镜像里没有 bun，用 npm 装 bun 与 @anthropic-ai/claude-code CLI；比 curl 更可控且走同一个 registry",
  },
  {
    pattern: "acceptance/ci/Dockerfile.linux-desktop",
    reason: "227 的 Linux 测试镜像从 Node 基础镜像安装固定版本的 Bun，工作区依赖仍由 Bun 安装",
  },
  {
    pattern: "client/packages/maker-core/src/agents/claude-code/background-command-kind.ts",
    reason: "识别用户工作区的后台命令，不执行仓库的安装、测试或打包",
  },
  {
    pattern: "CHANGELOG.md",
    reason: "历史发版记录，不改历史叙事",
  },
  {
    pattern: "client/docs/design-evidence/**",
    reason: "上游设计迁移的历史采证记录，原样保留当时跑过的命令，不驱动本仓链路",
  },
  {
    pattern: "client/apps/desktop/src/renderer/i18n/locales/*/teamAutopilots.json",
    reason: "自动任务模板给数字员工的提示词：在**用户自己的项目**里跑依赖审计，与本仓包管理链无关",
  },
  {
    pattern: "client/packages/opencli-vendor/**",
    reason: "原样引入的第三方 CLI：它自己给用户机器上的插件装依赖，不驱动本仓链路",
  },
  {
    pattern: "server/control-plane/awb_cp/app.py",
    reason: "执行节点按官方 npm 分发包安装 / 升级引擎 CLI（Claude Code、Codex），是节点运行时的引擎更新链路，与本仓包管理链无关",
  },
  {
    pattern: "server/control-plane/awb_cp/static/admin/assets/*",
    reason: "执行节点按官方 npm 分发包安装 / 升级引擎 CLI（Claude Code、Codex），是节点运行时的引擎更新链路，与本仓包管理链无关（管理端构建产物里的进度文案）",
  },
  {
    pattern: "server/control-plane/frontend/src/pages/nodes/engineProgress.ts",
    reason: "执行节点按官方 npm 分发包安装 / 升级引擎 CLI（Claude Code、Codex），是节点运行时的引擎更新链路，与本仓包管理链无关（管理端进度文案）",
  },
  {
    pattern: "server/tests/test_engine_update.py",
    reason: "执行节点按官方 npm 分发包安装 / 升级引擎 CLI（Claude Code、Codex），是节点运行时的引擎更新链路，与本仓包管理链无关（单测）",
  },
  {
    pattern: "acceptance/用例清单.md",
    reason: "执行节点按官方 npm 分发包安装 / 升级引擎 CLI（Claude Code、Codex），是节点运行时的引擎更新链路，与本仓包管理链无关（验收用例描述）",
  },
  {
    pattern: "docs/release/发版公告-*.json",
    reason: "已发布的历史公告：说的是用户自己配置的 npx 型 MCP，不改历史叙事",
  },
  {
    pattern: "docs/plans/Cindy上游接入清单-*.md",
    reason: "上游接入清单：转述上游 Cindy 提交里的命令，用来说明为什么不接，不驱动本仓链路",
  },
  {
    pattern: "client/apps/desktop/drizzle/0022_curvy_luckman.sql",
    reason:
      "已被 drizzle/migration-baseline.json 按 SHA256 冻结（改一个字节 db:validate 就红）；且这段只描述 mr-21 时期一次性 dev 情形",
  },
];

/** 把 `**` / `*` 通配转成正则；`*` 不跨 `/`，`**` 跨。 */
export function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = escaped
    .split("**")
    .map((part) => part.replace(/\*/g, "[^/]*"))
    .join(".*");
  return new RegExp(`^${body}$`);
}

function compile(list) {
  return list.map((entry) => ({ ...entry, regexp: globToRegExp(entry.pattern) }));
}

/**
 * 真的是「在调用包管理器」的形态。
 *
 * 子命令用**闭集**是不够的：`pnpm sync:browser-runtime` 当年就是这样漏过去的。
 * 本仓的脚本名一律带冒号，外加 `--` 直传参数，所以三种形态都要认：
 *   1. `npx <bin>` / `npm|pnpm <已知子命令>`
 *   2. `npm|pnpm <name:sub>`（脚本名，如 sync:browser-runtime / db:reset）
 *   3. `npm|pnpm --<flag>`（如 pnpm --filter）
 *   4. `corepack <子命令>`
 */
export const PACKAGE_MANAGER_INVOCATION =
  /(?:\bnpx\s+[a-z@./-]|\b(?:npm|pnpm)\s+(?:install|i|run|dev|exec|ci|add|remove|rm|update|up|test|publish|pack|patch|patch-commit|licenses|why|ls|init|create|link|dedupe|prune|audit|outdated|rebuild|approve-builds)\b|\b(?:npm|pnpm)\s+[a-z][a-z0-9-]*:[a-z][a-z0-9:-]*|\b(?:npm|pnpm)\s+--|\bcorepack\s+(?:enable|prepare|use|install)\b)/g;

/**
 * 第二类风险：把**别人的**包管理器配置文件名当成「本仓」的标记。
 *
 * `login-all-hifi/extract.mjs` 当年就拿 `pnpm-workspace.yaml` 当仓库根哨兵，
 * 迁移后必定抛错，而这只在有人真去跑那个 demo 时才发现。这类引用本身不写
 * 包管理器调用（`pnpm-workspace.yaml` 里没有空白，命中不了上面那条正则），
 * 所以单独守一份精确清单。
 *
 * 允许存在的只有两种：面向**任意第三方仓库**的通用探测，以及说明「本仓为什么
 * 不配这个」。凡是指向本仓自身、或拿它当哨兵的，都必须先改掉。
 */
export const FOREIGN_PACKAGE_MANAGER_CONFIG_FILES =
  /(pnpm-workspace\.yaml|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|npm-shrinkwrap\.json)/;

/** @type {PackageManagerException[]} */
export const FOREIGN_CONFIG_REFERENCE_ALLOWLIST = [
  {
    pattern: "client/.github/dependabot.yml",
    reason: "注释：说明本仓没有这些 lockfile，所以不挂对应的 dependabot 生态",
  },
  {
    pattern: "client/packages/project-context/src/**",
    reason: GENERIC_PROJECT_DETECTION,
  },
  {
    pattern: "client/packages/project-context/README.md",
    reason: GENERIC_PROJECT_DETECTION,
  },
  {
    pattern: "client/apps/desktop/src/main/mcp-integrations/computer.ts",
    reason: GENERIC_PROJECT_DETECTION,
  },
  {
    pattern: "client/apps/desktop/src/main/mcp-integrations/__tests__/computer.test.ts",
    reason: GENERIC_PROJECT_DETECTION,
  },
  {
    pattern: "client/packages/lizi-mcps/src/lsp/detect/typescript.ts",
    reason: GENERIC_PROJECT_DETECTION,
  },
  {
    pattern: "client/scripts/shared/package-manager-allowlist.mjs",
    reason: "这份清单自己：「不许指向本仓」这条规则的正文必须写出文件名才讲得清",
  },
  {
    pattern: "client/scripts/__tests__/windows-bun-contract.test.mjs",
    reason: "门禁自己：断言说明里必须写出文件名才能讲清这条规则",
  },
  {
    pattern: "client/packages/design-tokens/src/paths.ts",
    reason: "注释：说明本仓用 bun workspaces、没有 pnpm-workspace.yaml，是在否认而不是当哨兵",
  },
  {
    pattern: "client/docs/dev-rules/engineering-conventions.md",
    reason: "规则正文：讲「不许拿它当本仓哨兵」时必须写出文件名，否则读不懂",
  },
];

// 编译放在两份清单之后：常量在模块顶层按顺序求值，前置会撞 TDZ。
const compiled = compile(PACKAGE_MANAGER_ALLOWLIST);
const compiledForeign = compile(FOREIGN_CONFIG_REFERENCE_ALLOWLIST);

/** 返回该路径命中的例外条目（未登记则返回 undefined）。 */
export function findPackageManagerException(file) {
  return compiled.find((entry) => entry.regexp.test(file));
}

/** 同上，作用于「别人的包管理器配置文件名」那份清单。 */
export function findForeignConfigReferenceException(file) {
  return compiledForeign.find((entry) => entry.regexp.test(file));
}

