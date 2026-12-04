<p align="center">
  <img src="server/control-plane/docs-site/public/img/wordmark-light.png" alt="Kwork" width="260">
</p>

<h1 align="center">Kwork</h1>

<p align="center"><strong>面向团队的自托管 AI 工作台</strong></p>
<p align="center">一份订阅或自建网关，多人共用 · 独立账号和工作区 · 网页管理端</p>

<p align="center">
  <a href="docs/ops/部署手册-生产总览.md"><strong>Docker 部署</strong></a> ·
  <a href="server/control-plane/docs-site/guide/quickstart.md">五分钟上手</a> ·
  <a href="LICENSE">Apache-2.0</a>
</p>

Claude Code 和 Codex 跑在你自己的 Linux 服务器上。团队成员用各自的 Kwork 账号登录桌面端，管理员统一配置订阅或网关、分配额度和查看用量。

## 设计理念

团队共用的是执行节点上的 **模型订阅或网关**。每个人独立使用的是 **Kwork 账号和工作环境**。

- **执行环境留在服务器。** 管理员在控制面与执行节点上统一完成模型接入配置。成员换一台电脑登录 Kwork，Claude Code 与 Codex 仍在服务器上运行。
- **每个成员都有自己的隔离环境。** 执行节点给每个 Kwork 账号分配独立的 Linux 用户、家目录和工作区。AI 以该用户身份在沙箱里运行，其他成员的目录不挂载到它的环境里。项目文件、会话历史和运行进程按账号隔离。
- **用一个管理端管整个团队。** 成员增减、模型接入和用量管理都在同一个网页管理端完成。

## 系统架构

```mermaid
flowchart LR
  subgraph Client["成员电脑"]
    Desktop["Kwork 桌面端 (Electron)"]
    HostTools["本机命令 / 文件 / 浏览器工具"]
    Desktop --> HostTools
  end
  subgraph CP["控制面 Control Plane"]
    Auth["身份认证 · 节点分配 · 模型目录"]
    MySQL_CP["MySQL"]
    MinIO["MinIO 对象存储"]
    Auth --> MySQL_CP
    Auth --> MinIO
  end
  subgraph Node["执行节点 Execution Node"]
    Bridge["Node Bridge / Supervisor"]
    Sandbox["独立 Linux 用户 + bwrap 沙箱 (Claude Code / Codex)"]
    Bridge --> Sandbox
  end
  Desktop <-->|"HTTPS 登录 / SSE 团队事件"| Auth
  Auth <-->|"HTTP(S) 配置同步 / 心跳"| Bridge
  Desktop <-->|"HTTP(S) RPC / WSS 对话与终端"| Bridge
  Sandbox -.->|"反向隧道调用 kwork_host"| HostTools
```

一套部署由 **一个控制面和一台或多台 Linux 执行节点**组成。控制面负责登录、节点分配、团队协作和网页管理端。执行节点运行 Claude Code 与 Codex、维护共享订阅或网关，并按成员记录用量。登录后，桌面端拿着短期凭证直连成员所属节点。

| 链路 | 协议与用途 |
| --- | --- |
| 桌面端 → 控制面 | **HTTPS** 登录；通过 **SSE** 接收 Team 实时事件。管理浏览器也通过 HTTPS 访问控制面。 |
| 控制面 ↔ 执行节点 | **HTTP(S)** 心跳、配置同步和节点管理请求。 |
| 桌面端 ↔ 执行节点 | **HTTP(S)** RPC 和文件上传下载；**WebSocket** 传输对话、交互终端和文件变更通知，启用 TLS 后使用 **WSS**。 |
| 执行节点 → 引擎 | 通过本地 **Unix Socket** 接入每个成员的引擎进程。Claude 的对话通道使用 cc-mgr 的 **NDJSON** 消息，Codex 使用 app-server 的 **JSON-RPC**。 |
| 引擎 → 工具 | 通过 **MCP** 调用工具。本地 MCP 服务可走 **stdio**，远程服务可走 **HTTP / SSE**。服务器上的 AI 发起本机工具调用时，由在线的 Kwork 桌面端在成员电脑上运行命令、读写文件。 |
| 引擎 → 模型服务 | 节点上的引擎通过 **HTTPS** 连接官方订阅或配置的兼容网关。 |

控制面和执行节点使用 **MySQL** 保存服务端元数据。控制面使用 **MinIO** 保存附件、头像和安装包。工作区留在执行节点的数据卷上，桌面端使用本地 **SQLite** 保存客户端数据。[部署拓扑](docs/ops/部署手册-生产总览.md#1-拓扑)

## Solo · 团队里每个人的 AI 工作台

成员可以新建空白项目、上传本机文件夹，或通过 SSH 接入另一台机器上的项目。AI 读了什么文件、改了什么、跑了哪些命令，都能在会话里查看。服务器端任务发出去后可以继续跑，关闭桌面客户端后回来仍能看结果。

需要打开电脑上的网页、操作桌面软件或上传本机文件时，可以使用 Kwork 的桌面工具。此类操作在连接的电脑上执行，需要客户端在线。[项目与工作区](server/control-plane/docs-site/solo/projects.md) · [桌面工具](server/control-plane/docs-site/solo/desktop-tools.md)

## 管理端 · 订阅和个人额度分别看

| 你要管什么 | 在管理端能做什么 |
| --- | --- |
| **成员账号** | 开通、停用成员账号，并为成员分配执行节点。 |
| **节点模型与订阅** | 完成引擎授权或网关配置，查看节点余量与模型目录。 |
| **个人用量** | 按成员配置 Kwork 额度、查看用量，了解额度消耗在哪些成员的任务上。 |

## Team · 每个数字员工有自己的工位

Team 的任务协作参考 [Multica](https://multica.ai/docs/zh)。团队可以把任务分给数字员工或小队，在任务里补充要求、查看进度并验收结果。

**每个数字员工以独立的 Linux 用户身份在服务器上运行，有自己的工位。** 研发员工可以在自己的工位修复问题并提交 PR，测试员工在另一个工位复测，把结果写回同一张任务卡。员工所有者和团队管理员可以打开获准访问的工位目录，查看文件或开终端。[Team 使用指南](server/control-plane/docs-site/team/overview.md)

## 三步开始

1. **管理员部署并配置模型接入。** 按[部署手册](docs/ops/部署手册-生产总览.md)搭建 Kwork Server，在管理端添加执行节点、完成引擎配置并开通成员账号。
2. **成员安装并登录。** 从管理员处获取桌面安装包、服务器地址和自己的账号。
3. **打开项目，发出第一个任务。** 在 Solo 新建项目或导入代码，选择 Claude Code 或 Codex，告诉它要做什么、怎样算完成。[五分钟上手](server/control-plane/docs-site/guide/quickstart.md)

桌面客户端基于 [Cindy](https://github.com/makecindy/cindy)。

## 许可证

Kwork 源代码采用 [Apache License 2.0](LICENSE)，允许商用、修改和再分发。桌面端保留 Cindy 的[许可文本](client/LICENSE)和[署名说明](client/NOTICE)。第三方组件沿用各自的许可证。
