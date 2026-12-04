# ADR-0002：客户端底座采用 Cindy（整仓 fork）；产品品牌 Kwork

- 状态：Accepted（2026-08-12 修订远程模型见 ADR-0003；**2026-08-14 明确产品品牌**；**2026-09-07 决策 5 的「弱化 Codex」被 ADR-0012 取代，Codex 已作为一等引擎接入**）  
- 取代：ADR-0001（Codexia / CloudCLI）

## 背景

需要可改的桌面级 Agent 工作台 UI，首发引擎为 Claude Code。Codexia 路径在会话深度、许可与工程摩擦上不合适。开源 **Cindy**（Apache-2.0）提供成熟 Electron 客户端与 Claude harness 体验。

对用户交付时，本产品桌面端品牌定为 **Kwork**（展示名 / 安装包 `productName` / `BRAND_NAME`），而不是对外再叫「Cindy」。

## 决策

1. **工程底座**：fork 开源 Cindy 的桌面部分（本仓 `client/`；包作用域仍多 `@cindy/*`）。不包含 Android / iOS。  
2. **产品品牌**：**Kwork** — 用户可见名称、窗口标题、打包产物名以 Kwork 为准。  
3. **远程执行与多用户隔离不走** 上游默认 SSH remote 产品路径；见 ADR-0003。  
4. 在 fork 上增加 **AWB Remote Provider**（Server URL + Access Token + fs/session/turn + cc-mgr）。  
5. 默认 Skip 云登录硬门、弱化 IM；首发只放 Claude Code 一个引擎。**（Codex 部分已被 [ADR-0012](0012-Codex引擎接入AWB.md) 取代：Codex 现为一等引擎，产品模式下与 Claude Code 并列可选。IM 部分仍然成立。）**  
6. Codexia / codexia-web / CloudCLI 主路径作废。

## 命名后果

| 说 | 指 |
|---|---|
| Kwork | 产品客户端（对用户、运维手册、验收） |
| Cindy | 上游开源项目与本仓 `client/` 来源；历史 ADR/计划文件名可保留 |
| `@cindy/*` | 工程包名，不要求改成 `@kwork/*` 才算品牌完成 |

## 其它后果

- 获得桌面 UI 与 Claude 交互资产，避免从零画壳。  
- 必须自研 Kwork Server（agentim 同构应用协议）。  
- 接线成本集中在 transport / 产品裁剪 / 品牌标识，而非「配 SSH 就算远程」。  
