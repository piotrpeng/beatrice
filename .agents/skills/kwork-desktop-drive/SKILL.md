---
name: kwork-desktop-drive
description: 在本机 Kwork-dev 上交互式走查：看界面结构、按编号点击 / 输入、截图、复现 bug，一次 host_exec 跑一段脚本。用户说「去 dev 上看看」「点一下试试」「复现一下」「截个图看看现在什么样」，或改完界面要在真实客户端里走一遍时使用。画原型、出方案对比图、量尺寸用 kwork-ui-prototype。
---

# Kwork 桌面走查

`acceptance/desktop/drive.mjs` 附着本机 Kwork-dev 主窗口，执行从 stdin 读进来的一段脚本，执行完断开。不用先写临时文件，一次 `host_exec` 就能看、点、截。

客户端端到端测试统一走[测试服务器 227](../../../docs/guides/开发手册-远程测试机.md#21-端到端验证)。本 Skill 用于在用户本机复现交互、查看界面或截图。

## 跑一段

先同步本机检出（`host_exec`，`cwd` 为 `D:\Document\项目管理系统\kwork`）：`git pull --ff-only origin Kwork`。本机检出有未提交改动导致拉不下来时停下问用户。

然后 `host_exec`，`shell: 'gitbash'`，`cwd` 同上：

```bash
ACC_LOCK_OWNER="<会话标题>" ACC_LOCK_WAIT=60 sh acceptance/ci/dev_lock.sh node acceptance/desktop/drive.mjs <<'EOF'
await go(page, '#/settings')
log(await snap('main'))
EOF
```

- 连不上 `9222`：dev 没在跑，按 `AGENTS.md`「手动重启」起 dev。
- `exit 75`：本机 dev 锁被占用，过一会儿再来，不删别人的锁。
- 截图一直卡住：主窗口最小化了，请用户把窗口打开。
- 要等 agent 回复这类长操作：用 `host_exec` 的 `detached` 模式跑，输出重定向到日志再读。

## 脚本里能用什么

脚本是 async 函数体，不用 import：

| 名字 | 作用 |
|---|---|
| `page` / `browser` | Playwright 的主窗口和连接 |
| `log(...v)` | 唯一的输出口；字符串原样打，其余转 JSON |
| `snap(scope?, { full? })` | 带编号（`[ref=e12]`）的可操作元素和标题，一行一个；`scope` 是 CSS 选择器，只看那一块。`full: true` 给完整语义树，含普通文字，体积大几倍 |
| `click(t)` / `fill(t, text)` | `t` 是编号（`'e12'`）、CSS 选择器或 Locator |
| `ref('e12')` | 编号对应的 Locator，要做别的操作时用 |
| `shot(file?, scope?)` | 截图存到本机 `%TEMP%\kwork-drive\`，打印路径；用 `host_download` 取回后用 Read 看 |
| `desktop.mjs` 的全部导出 | `go(page, hash)`、`press`、`openRightTab`、`chooseEngine`、`newSession` 等，用法见该文件里各函数的注释 |

## 省 token

读回的快照会一直留在上下文里，体积比少调一次工具更要紧。整页 `snap()` 在新建页约 3 千字符（`full` 约 2.2 万），侧栏会话越多越长。

- 知道要看哪块就先圈范围：`snap('[data-testid="create-agent-shell"]')`、`snap('[role="dialog"]')`、`snap('[role="menu"]')`。
- 要读的是文字（消息内容、列表项说明、报错）时，用 `page.locator(...).innerText()` 只取那一段，比 `full: true` 小得多。
- 只为确认一件事时，`log` 出结论（`(await ref('e12')).isVisible()`、一段文字），别把整个快照打回来。

## 编号规则

- 编号只对最近一次 `snap` 有效。下一次运行里直接按编号操作时，会按上次的范围重拍一次，那个编号的角色和名字没变才执行，变了就报「界面变了」，重新 `snap` 再操作。
- 每次运行编号都从 `e1` 重新数。上一次运行里 `snap` 过不止一次的，最后那次的编号可能对不上重拍的结果，会报「界面变了」；要跨运行用编号，那次运行只 `snap` 一次。
- 跨多步、要稳定引用的元素，用 `data-testid`（`'[data-testid="inbox-row"]'`）或 `page.getByRole(...)`。
- radix 菜单、下拉的选项 `click` 常超时，改用 `press(await ref('e12'))`，它按真实指针事件派发。

## 规矩

- 只附着主窗口：换页面用 `go(page, hash)`，不用 `page.goto`，不新建、不关闭窗口；脚本结束时运行器自己断开，不要调 `browser.close()`。
- 走查不改登录态：`drive.mjs` 不检查当前是哪个账号、不切账号；停在登录页时调 `ensureLoggedIn(page)` 用 `marcus` 登回。
- 建的东西带 `acc-` 前缀，走查完删掉。
- 结论落在可观察的状态上（文字、属性、元素在不在），截图只作辅助证据。
- 原生打开 / 保存文件框、`setInputFiles` 的做法见 [本地开发手册的原生文件对话框](../../../docs/guides/开发手册-本地启动.md#原生文件对话框)。
