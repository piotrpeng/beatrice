---
name: kwork-ui-prototype
description: 在本机 Kwork-dev 的真实界面上画原型、出几个 UI 方案的对比图、核对两处界面是否一致：把界面复制一份浮在原位置，只改副本、截图，不改代码。用户说「画原型」「给我看原型图」「改完长什么样」「对比几个方案」「这两处看起来不一样」，或给界面改动出方案、改完要实机核对时使用。
---

# Kwork 界面原型

在用户本机正在跑的 Kwork-dev 上，用 Playwright `connectOverCDP` 附着主窗口，把要改的区域（列表栏、卡片、面板）深拷贝一份浮在原位置，在副本上按方案改样子再截图。真实节点（React 管的）一个都不碰，截完删掉副本、把窗口切回原地址；产品代码、用户数据都不动。原型用的是真实的数据、字体、主题和样式，比手画的示意图可信。

脚本在本 skill 的 `scripts/`，本机通过仓库检出直接运行（`D:\Document\项目管理系统\kwork`，下称「本机检出」）：

| 脚本 | 在哪跑 | 干什么 |
|---|---|---|
| `preflight.ps1` | 本机 | dev 在不在、dev 锁谁占着、主窗口是否最小化、本机检出在哪个提交 |
| `proto.mjs <config>` | 本机，经 dev 锁 | 按配置复制区域、改副本、截图 |
| `measure.mjs <config>` | 本机，经 dev 锁 | 量行高、字号、字重、行高、颜色、位置，输出 JSON |
| `reset-viewport.mjs` | 本机 | 截图超时后清掉残留的视口模拟 |
| `compose.py` | Linux 开发工作区 | 几张截图横排拼成一张对比图 |

## 流程

1. **同步本机检出**：`host_exec`，`cwd` 为本机检出，`git pull --ff-only origin Kwork`。本机检出有未提交改动导致拉不下来时停下问用户。
2. **检查**：`pwsh -File .agents\skills\kwork-ui-prototype\scripts\preflight.ps1`。
   - cdp 不通：dev 没在跑，按 `AGENTS.md`「手动重启」起 dev。
   - 主窗口最小化：截图会一直卡住。请用户把窗口打开，不要自己去恢复用户的窗口。
   - dev 锁被占：有人在跑桌面用例，下一步经锁排队；`exit 75` 是「没轮到」，等一会儿再来，不删别人的锁。
3. **写配置**：用 `host_write` 写到 `C:\Temp\ui-proto\<题目>\config.mjs`，格式见 `proto.mjs` 文件头，样例见 `examples/inbox-unread-dot.config.mjs`。
   - 每个方案一张：先放「现状」，再放各方案；推荐的那张名字里带上。
   - 用有数据的空间（演示空间，`marcus` 名下 slug `demo`）。`waitFor` 超时多半是空间选错了，或那个空间里没数据。
   - `target` 优先用现成的 `data-testid`（如 `inbox-list-pane`、`chat-list-pane`）。
   - `mutate` 在页面里执行：写成自包含的箭头函数，只操作传进来的副本 `root`。
4. **截图**：`host_exec`，`shell: 'gitbash'`，`cwd` 为本机检出：
   ```bash
   ACC_LOCK_OWNER="<会话标题>" ACC_LOCK_WAIT=60 sh acceptance/ci/dev_lock.sh \
     node .agents/skills/kwork-ui-prototype/scripts/proto.mjs C:/Temp/ui-proto/<题目>/config.mjs
   ```
5. **自检**：`host_download` 把每张 PNG 拉到 scratchpad，逐张用 Read 看一遍，确认改出来的样子和方案描述一致再给用户；不对就改 `mutate` 重跑。
6. **拼图交付**：在开发工作区 `python3 .agents/skills/kwork-ui-prototype/scripts/compose.py <输出.png> "NOW=now.png" "A (recommended)=A.png" ...`；用 `host_upload` 传回 `C:\Temp\ui-proto\<题目>\`。回复里用 `cindy-ui` 的 `image` 组件放 scratchpad 里的对比图，同时写出本机路径；逐个方案写一两句代价，标明推荐和理由，最后请用户定。

## 核对两处界面是否一致

改完说「已统一」之前，两边各量一次再下结论，不能只比类名：

- `measure.mjs` 配置里每处一条（`rows` 行选择器、`pane` 列表栏），在本机检出经 dev 锁运行，结果在 `<out>/measure.json`。
- 逐项比：行高、宽度、行到列表栏左右边框的距离、头像位置、每段文字的 x / y、字号、字重、行高、颜色，以及标题栏高度和分隔线。
- 汇报写清还剩哪些差异，以及哪些是因为内容不同而保留的。

## 规矩

- 只改副本：`mutate` 不碰原节点，不调 `browser.close()`（只断开，不碰 dev 进程），脚本结束时切回原地址。
- 新样式只能用源码里已经出现过的 Tailwind 类（没出现过的类不会被编译出来），其余用行内样式写。
- 截图是静止的一帧：转圈、呼吸这类动效在回复里用文字说明。
- 截图超时后先跑 `reset-viewport.mjs`，并告诉用户：窗口打开后界面如果挤在一小块，按 Ctrl+R。
- 服务器没有中文字体：拼图标签用字母 / 英文，中文说明写在回复里。
- 原型阶段不改产品代码；用户拍板后再按正常流程开 worktree 改代码，改完用 `measure.mjs` 和截图核对实际效果。
