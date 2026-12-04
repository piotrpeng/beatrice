---
name: kwork-user-docs
description: 发版前把用户使用文档（控制面 /help/，`server/control-plane/docs-site/`）同步到这一版：先理出「改哪些页、重截哪些图」，再直接改文字、重截图、构建核对、提交，不用等用户确认。用户说「同步用户文档」「更新帮助文档」「文档跟上这一版」，或发版流程走到「用户文档」这一步时使用。
---

# 同步用户使用文档

文档跟着服务端镜像发布：`docs-site/` 在镜像构建时打进控制面，CP 在 `/help/` 托管。所以文档要在服务端打包前改完、提交。

分两段：先出计划，再按计划写。计划不用交给用户审，理清楚就直接动手；做完在汇报里列出改了什么。

## 1. 出计划

**锁定区间。** `BASE` 是上一版服务端在 `CHANGELOG.md` 里记的「用户文档」那一行的同步截止提交，`END` 是这版的功能截止提交。CHANGELOG 里还没有这一行时，`BASE` 用文档站首版的提交 `b8ba9b5e65`。

**列出用户能感知的变化。** 这一版已经按 [`kwork-release-notes`](../kwork-release-notes/SKILL.md) 做过覆盖账的，直接用它纳入的条目，不重扫。没做的，按那份 skill 第 2、3 节的口径过一遍 `git log BASE..END`。除了客户端，团队功能、管理员给用户开的开关这类服务端变化也要算进来。管理员和运维才看得到的变化不进用户文档。

**逐条对到文档。** 在 `docs-site/` 里 grep 功能名和界面文案，找出受影响的页面和图片。每条归到下面一种：

| 处理 | 什么时候用 |
|---|---|
| 改文字 | 页面里写的入口、按钮名、选项、步骤、限制和最终代码对不上 |
| 重截图 | 图里的界面变了。图名就是 `public/img/` 下的相对路径，配方在 `scripts/shots.json` |
| 新增页 / 节 | 新能力在现有页里没地方放，要说清挂在侧栏哪一组（`.vitepress/config.mts`） |
| 删 | 功能下线了，或在产品模式里被藏掉了（对照 `docs/guides/AWB-隐藏清单.md`） |
| 不改 | 用户感知不到，或者文档本来就没写到那么细 |

`docs/plans/用户文档待补截图.md` 里补图条件已经满足的，一并列进计划。

**写进任务笔记。** 列一张表：变化、页面、处理、拟写的要点（一句话）、要重截的图；这版不用改的条目各写一句原因。接着就进入撰写，最后的汇报里带上这张表。

## 2. 按计划撰写

在 worktree 里改（`task/user-docs-<版本>`），只动计划里列出的页面和图片。

**文字。**
- 写之前去最终代码和真实界面里核对入口名、按钮名、选项。不靠猜、不照抄提交标题；查不到证据的不写，记进 `docs/plans/用户文档待补截图.md` 并在汇报里说明。
- 口吻跟现有页面一致：写给普通用户看，说在哪儿点、会看到什么、有什么限制，不写组件名、接口名、文件路径。
- 行为变了就直接改成现在的样子，不留「已改为」「新版本中」这类字眼。
- 新增页面要加进侧栏。要是 `kwork_helper` 能力清单（`client/packages/lizi-mcps/src/xdt-helper/capabilities.ts`）里 `user-docs` 那条列的文档覆盖范围变了，一起改。

**截图。** 截图在本机 Kwork-dev 上截，用 `marcus` 账号，数据来自 `shots.json` 的 `vars`：Solo 项目「官网改版」及其会话，Team 用 lab 的演示空间。

1. 改配方：界面变了就改对应条目的定位、裁剪范围；新图就加一条。字段说明在 `scripts/shoot.mjs` 文件头。演示数据被重建、id 变了，就改 `vars`。
2. 提交并 push 任务分支，在本机把它取成一个临时检出。本机检出里可能有用户自己没提交的改动，所以不在那份检出上切分支或 pull。`host_exec`，`shell: 'gitbash'`，`cwd` 为 `D:\Document\项目管理系统\kwork`：

   ```bash
   git fetch origin task/user-docs-<版本> && git worktree add --detach /c/Temp/kwork-docs-wt FETCH_HEAD
   ```

3. 经 dev 锁跑脚本，`cwd` 同上。脚本会借本机检出的 `client/node_modules`，所以临时检出里不用装依赖：

   ```bash
   ACC_LOCK_OWNER="<会话标题>" ACC_LOCK_WAIT=600 sh acceptance/ci/dev_lock.sh node /c/Temp/kwork-docs-wt/server/control-plane/docs-site/scripts/shoot.mjs team/goal solo/session
   ```

   全部截完后执行 `git worktree remove --force /c/Temp/kwork-docs-wt`，把临时检出删掉。

   不带图名就重截全部。产物在本机 `%TEMP%\kwork-docs-shots\`，逐张 `host_download` 到 worktree 的 `public/img/<图名>.webp`，用 Read 看一遍再提交。连不上 9222 说明 dev 没起，按 `AGENTS.md`「手动重启」起好再来。exit 75 是有人在跑桌面用例，排队等。
4. 截图依赖的东西要是在演示数据里没有（比如要先跑出一段对话），就用 `kwork-desktop-drive` 在 dev 上造出来。造出来的东西留着，记进 `vars`，下次还能截出同一张图。

**核对。** 在 `docs-site/` 下 `bun install --frozen-lockfile && bun run build` 构建通过。构建会先跑 `scripts/check-shots.mjs`：`public/img/` 里每张图都要有配方，每条配方也都要有对应的图，对不上就直接失败。镜像构建也会走这一步。再起个静态服务，挂在 `/help/` 下，用无头 Chromium 把全站页面和图片爬一遍，不能有 4xx 和页面报错。新改的页面浅色、深色各截一张看看。

**提交。** 中文提交，写清楚「这一版的用户文档同步了什么」。然后 rebase、合回 `Kwork`、push。再到 `CHANGELOG.md` 这一版服务端那一节写「用户文档」一行：同步截止提交，加上改了哪几页、重截了几张图；没改就写「无需改动」和原因。

## 规矩

- 文档只写 `END` 时用户真正能用到的能力，入口被藏掉的不写。
- 拿不到证据、界面截不出来的，在汇报里照实写，并记进 `docs/plans/用户文档待补截图.md`，不要编一张图或一段说明。
