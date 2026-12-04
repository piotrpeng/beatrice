<!-- Modified by the Kwork project. -->
# 开发环境与依赖准备

> **读取时机**：首次克隆、创建新 worktree、缺少依赖或安装命令失败时

## 环境要求

Windows x64 是本仓唯一支持的开发与打包平台。Node.js 与 bun 版本以根 `package.json`
的 `engines` 和 `packageManager` 为准。

- Git 与 Git LFS。

先核对实际版本：

```bash
node --version
bun --version
git lfs version
```

## 安装

安装只走仓库根的 `install:deps`——它调 `scripts/bun-install.mjs`，统一补
`--frozen-lockfile`，不要直接跑裸 `bun install`。Windows 上补 `--os=win32 --cpu=x64`，
只装发行目标；Linux 开发工作区装本机平台的包并 `--ignore-scripts`（没有编译工具链、
不起 Electron），装完自动补 better-sqlite3 的预编译包，够跑类型检查和单测。

```bash
git clone https://github.com/makecindy/cindy.git
cd cindy
git lfs pull
bun run install:deps
```

postinstall 会 best-effort 自动下载 Desktop runtime 二进制（claude／codex／ripgrep，
不入 git；失败只告警不阻断）。dev 启动前的 guard 会按同一份 runtime kind 清单再确认：
全新 clone／worktree 缺少任何一项时都会自动补下载，仍无法准备才会中止 dev 启动并给出
明确错误。正常情况下无需手动安装二进制。

新 worktree 不共享 `node_modules`。确认 checkout 已完成且根 `package.json` 存在后，
在该 worktree 内重新运行 `bun run install:deps`。

## 不变量

- 公开版本不包含内建插件种子；插件通过 SkillHub 或手动安装。不要把任何访问令牌写入
  仓库、Git 配置或脚本。
- Desktop runtime 二进制（claude／codex／ripgrep）的版本由仓库维护者统一判断与升级；贡献者和
  Agent 不要修改 `tools/<kind>/latest.json` 的版本 pin，也不要主动升级二进制。
- 依赖和命令的事实源是当前 checkout 的 `package.json` 与脚本。文档和脚本冲突时，
  先核对代码并修正文档，不要继续执行已失效命令。
- 不要把其他 checkout 的 `node_modules`、用户数据、授权文件或数据库复制进当前工作区。

贡献方式与 PR 流程见仓库根 [`CONTRIBUTING.md`](../../CONTRIBUTING.md)。
