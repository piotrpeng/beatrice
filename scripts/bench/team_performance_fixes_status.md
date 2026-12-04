# Team 第二轮性能修复：验证状态

2026-11-07，本机 Windows，用户明确授权在当前机器修改。任务分支 `task/team-perf-round2`，基线 `a81ba9cceb`。未重启或部署 Kwork-dev / lab，未使用真实用户数据。

## 已实现

1. ZIP 项目下载改为初始化判定后的按需 context manager；复用已有目录不下载，失败清理节点私有临时文件。
2. 工具媒体读取改为 main-only `readMediaFile`，不走 UI `replay(0)`、不压实完整事件或构造快照；每批重新向 CP 对账鉴权，inline 同样鉴权；每文件仍独立取票。保留 scope/epoch/generation/branch/syncVersion 失效检查。
3. fork/回退各阶段请求内只读一份源历史，按 run 建索引；fork 按连续 run、2000 事件/1MiB 合批写对象，保留超大单事件、seq/run_seq/归属与事务清理。
4. 快照链用一次 Git log 读取提交、父信息、正文，不再每提交启动两个 Git；顺序、foreign commit 过滤、多 parent、折行 trailer 不变。
5. 原始事件固定 100ms 合批，首条、交互、终态立即；按已确认 raw seq 和 interaction 数推进紧急水位，普通尾流不继承紧急；响应不回传节点未使用的原始事件。

无新增用户功能/MCP 工具参数/能力，故 MCP 与能力清单不变。原始事件确认响应删未消费字段，CP 与执行节点需同版本升级。Solo 的共用快照列表读取也受益；Team 控制/媒体/原始 sink 不改 Solo 的会话发送；ZIP 仅上传型 AWB 项目，SSH 无该来源，聊天控制与媒体仍覆盖 Server scratch。

## 验证证据

- 客户端 6 个相关文件：75 passed（最后一次 15:07）。覆盖 replay/media/IPC/runtime/files/compaction。
- CP 两相关文件 `test_team_chat_native.py`、`test_team_turn_change_commands.py`：55 passed。新增 9 项含双引擎×scratch/SSH、多 run 多次 fork/rollback、对象 GET/PUT 计数、bytes/count/单大事件、失败清理及快照/media/patch 归属。
- 节点 `test_team_native_node.py`、`test_team_run_delivery_cleanup.py`、`test_team_message_sink.py`、`test_savepoints.py`：141 passed、2 已有 POSIX skip（15:01后）。快照新增 folded trailer 后另跑 targeted 4 passed。
- ZIP/runner Windows 支持分支：18 passed、8 deselected。这8项涉及真实目录 fd/软链/root属主/Linux进程，**不是通过**。
- 原始事件 deterministic fake clock：旧路径9次POST，新路径4次，首条/交互/结束发送时刻不延后。新增确认control后普通尾流测试旧实现7次POST、新实现1次后返回。
- mutation：恢复旧媒体IPC时K读取测试失败；fork MAX_EVENTS=1导致PUT12!=3失败；perrun重换全chat输入失败。全部恢复并复绿。ZIP及快照改前测试分别在第二次下载和进程数13!=10失败；raw改前时序和回声测试失败。
- Python AST/compile、git diff --check、新增5个验收编号针对性检查通过。

Windows Python 产品导入因现有 ownership 模块在 import 时使用缺失 O_DIRECTORY/O_NOFOLLOW 常量，直接 pytest collect 失败。本次仅在测试启动进程中补缺失 O_DIRECTORY/O_NOFOLLOW/O_NONBLOCK=0，让不调用这些 POSIX 安全路径的真实 CP/算法断言可运行，**不修改产品兼容层、不改变 os.name、不把替代常量当 Linux 安全验证**。

纯逻辑运行示例（cwd=server）：

```powershell
@'
import os
for name in ('O_DIRECTORY','O_NOFOLLOW','O_NONBLOCK'):
    if not hasattr(os,name): setattr(os,name,0)
import pytest
raise SystemExit(pytest.main(['-q','-p','no:cacheprovider','tests/test_team_chat_native.py','tests/test_team_turn_change_commands.py']))
'@ | python -
```

## Linux 补测与验收边界

- 初次 Windows 全文件运行中的7项 POSIX-only 环境失败和1项root skip，已在真实 Linux 补测，不删断言、不加skip造绿。delivery fixture同步禁用新旧两个定时调度，保留生产close/flush/retry断言；完整delivery复绿。
- 用户要求继续修复并尽可能推送合并后，使用现有 SSH 别名“测试服务器”（192.0.2.11）和已有 `kwork-execution-node:lab` 镜像，在**无网络、无端口、无业务卷**的 `docker run --rm --network none --memory=3g --cpus=2` 一次性容器中运行提交源码快照。只读挂载任务专属临时输入，离线安装pytest/httpx2/ldap3；未操作该机lab检出或服务。
- Linux相关10文件：**297 passed、44 subtests passed、2 skipped，128.38s**。文件为 native_node、run_delivery_cleanup、message_sink、runner_resilience、repos、savepoints、chat_native、turn_change_commands、turn_changes、fork_workspace。两项skip仅为显式非POSIX拒绝分支，Linux无法触发；root/operator读写、真实fd/symlink、快照/fork均跑到。镜像ID `sha256:5e21ccd1a19ff684ba4d57472bc029fbdd91b7d51ca1841e6d10c82cacf5d3ec`，Python3.11.16/SQLAlchemy2.1.6，CP仍使用独立SQLite单测库，无真实模型/SSH靶机。
- 首轮Linux暴露已有reaper测试在Popen后立即读/proc的fork/exec竞态。测试改为子进程ready握手（select超时5s），仍严格检查只收本次运行、不伤其它进程；复测全绿。没有修改reaper产品代码。
- 全仓清单原有D-2122撞号、D-1985/D-1986缺脚本已按真实行为补齐：保留更早Solo D-2122，Team重名任务用例改D-2126；新增真实生图与builtin设置验收脚本，不以Read图替代生图。当前清单检查与脚本语法检查通过。真实桌面验收仍待验收轮，未冒充已实跑。
- 新增真实 ZIP 项目复用 E2E W-1131 已入库但未跑真环境；其余正常行为沿用 D-1953/1954/1955/1963/1964、原生对话公共入口，内部计数由相关单测负责。

线上/lab均未应用本批修复；push不会自动部署节点。发版/验收轮需CP与执行节点同版本，桌面也需更新后才能体验媒体读取改进。

## 后两项实验

详见 [实验报告](team_performance_audit.md) 及同目录两个脚本/JSON。产品没有修改。

- 自动化 A30/V1000：30次重复活动SELECT、30000次ORM/JSON物化，本机SQLite HTTP中位598.657ms。支持后续局部批量读取优化，不代表已测生产MySQL。
- Timeline 2000条单长动态段：1999000次比较，CPU中位112.916ms；每10动态插根评论仅0.896ms。长回复串平方复制约5.241ms，不足以证明立即重构必要。
