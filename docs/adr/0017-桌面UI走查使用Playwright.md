# ADR-0017：桌面 UI 走查使用 Playwright

- 状态：Accepted
- 日期：2026-09-27
- 相关：ADR-0004（kwork_ssh 工具）、[本地开发手册](../guides/开发手册-本地启动.md#原生文件对话框)

## 背景

Kwork 桌面是 Windows-only 的 Electron 客户端。走查分成两类：Agent 临时探索真实界面，
以及仓库内可重复执行的自动化脚本。两类都要操作真实 renderer，并把结论落在可观察的状态上。

dev 实例开着 CDP（默认 `9222`，`XDT_CDP_PORT` 可覆写），`client/node_modules` 里已有
`playwright-core`，不需要再装别的驱动。

## 决策

1. **Agent 交互式走查用 Playwright 附着 dev 实例。** 经 dev 锁把一段脚本从 stdin 喂给
   `acceptance/desktop/drive.mjs`：它 `connectOverCDP` 附着主窗口，脚本里直接用 `page`、带编号的
   AI 快照（`ariaSnapshot({ mode: 'ai' })`）、按编号点击 / 输入、截图和 `desktop.mjs` 的 helper。
   一次 `host_exec` 完成「看、点、截」，不用先写临时文件；用法见仓库 skill `kwork-desktop-drive`。
2. **只附着现有主窗口。** 按 URL 前缀 `http://localhost:5173/#/` 选 page，排除语音浮层、
   资源用量窗口和 data URL。不新建、不关闭 BrowserWindow；需要换页面时在 renderer 里改
   `location.hash`。脚本结束用 `process.exit()` 断开，不调 `page.close()` / `context.close()`。
3. **仓库内自动化脚本同样用 Playwright。** 可独立执行的新脚本首选 `_electron.launch()`，由框架
   管理应用生命周期并产出稳定断言。
4. **不用裸 CDP、`cdp-eval.mjs`，不引入 WebdriverIO、Selenium 或模型驱动的走查工具。**
   Playwright 已覆盖两类场景，不再增加运行时依赖、模型额度与维护面。

## 影响

- 仓库不新增依赖，`playwright-core` 沿用 `browser-control-runtime` 带进来的版本。
- 走查片段是一次性的，经 stdin 交给 `drive.mjs`，不落文件、不进仓库；运行器和 helper 在仓库里，与桌面用例共用。
- 断言口径要求落在可观察状态上；截图只作辅助证据，不替代状态断言。
