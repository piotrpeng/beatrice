# ADR-0023：数字员工协作照 Multica 的设计在 AWB 内自建，不部署 Multica

- 状态：Accepted
- 日期：2026-10-23
- 相关：ADR-0006（数字员工身份模型）

## 背景

团队需要人和多个数字员工一起干活：把任务派给数字员工，它在 Server 上自己干，
边做边在任务里汇报，做完交给人验收，人随时能插话、能叫停。

[Multica](https://github.com/multica-ai/multica) 已经实现了这套模型：团队工作区、
任务看板、智能体、运行队列、小队、工作流、自动化、收件箱。两条路可选：

- **A. 部署 Multica**，让 Kwork 的执行节点充当它的运行时（每个 operator 跑一个
  官方 daemon），桌面里嵌它的网页
- **B. 在 AWB 内自建**，只借鉴 Multica 的设计

## 决策

**走 B。团队空间、任务、运行队列、触发路由全部在 AWB Server 内实现，不部署 Multica
服务端、不跑 Multica daemon、不引入它的代码和界面。**

Multica 的**设计**照抄，**代码**不引入。照抄的范围与偏离点见 [`CONTEXT.md`](../../CONTEXT.md)。

## 理由

**隔离。** Multica 的 daemon 直接起 AI 工具的 CLI：Claude 用 `bypassPermissions`，
Codex 用 `danger-full-access`，安全边界就是跑 daemon 的那个系统用户
（`.multica-upstream/apps/docs/content/docs/security-model.zh.mdx`）。它绕过了 cc-mgr、
额度闸、Server 模型目录和出口代理，按[隔离不变量](../guides/隔离不变量.md)算 P0。

**身份。** Multica 的智能体借用运行时主人的身份执行。Kwork 的数字员工是独立用户
（ADR-0006），有自己的 Linux 用户、工位和额度，这套机制已经绑在 User 上，自建可以
直接复用。

**一套系统。** 部署 Multica 意味着两套账号、多一个 PostgreSQL 和一套 Go 服务要运维，
用户在两个界面之间切换。

**许可。** Multica 在 Apache 2.0 之上加了条件：把它嵌进对外商用分发的产品，或对外
提供托管服务，需要商业授权；由它的界面代码衍生的界面不得去掉 Multica 的 logo 和
名称（`.multica-upstream/LICENSE` Part I）。只借设计不受这些条件约束。

## 代价

- 全部功能要自己建：控制面的共享数据和实时推送、节点上的无人值守执行、桌面看板
- Multica 后续的改进不会自动到来，要定期对照 `.multica-upstream/` 跟进
- 照抄时要逐处把 Multica 的「运行时」翻译成 Kwork 的「数字员工自己的归属节点」，
  把「本地目录」翻译成 SSH 项目
