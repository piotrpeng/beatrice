# Team performance audit — 后两项仅实验，不修产品

采样：2026-11-07 14:47–14:48（UTC+8）。**未碰 Kwork-dev/lab、真实用户、生产数据，未 commit/push，未改产品或既有测试。** 输入为自造 `acc-` 标记；数据库为新建独立 SQLite 内存库。归档 JSON 是本机一次运行，不是线上 SLO。

## 结论 / 必要性

1. **自动化 list 重复扫规则活动：已由真实 HTTP 路由和 SQLAlchemy 事件证实，值得后续单独修复。** 每条自动化查一次空间员工版本，查询数量随 A 线性（不是随 V 线性）；真正的额外负担是每次查询物化全空间 V 条，累计 A×V。在 A=30、V=1000 时本机中位约 599ms；即使匹配在前面，Python `next` 早退也没挡住 SQLAlchemy 默认缓冲下的 30000 次 ORM/JSON 物化。不能拿这个 SQLite 时间推算生产 MySQL 延迟，尚未测 MySQL 计划/网络。
2. **Timeline coalesce：存在已实测的段内平方扫描，长无根评论动态段值得后续定向处理。** 稀疏但不极端的 8 人×4动作、每分钟一条（相同 actor/action 间隔32分钟，超过5分钟窗口）在2000条形成1999000次真实谓词调用，中位113ms。每10动态插一个根评论时降为9000次/0.90ms，不能说“整个任务页必然平方”。
3. **Timeline 回复 spread：偏斜时平方复制成立，但本次不足以证明必须立即修或证明 UI 卡顿。** 2000条集中单串时约200万次元素复制，中位5.24ms；每串≤10回复则只有8173次复制/0.18ms。50/200/500条通常更低。应按实际最长串规模判优先级；本次不访问用户数据，无法给出真实分布。

本报告不建议 schema、缓存或其他产品改造。主代理的前5项修改不在本实验范围。

## 可复现

在仓库根目录，使用本 worktree 已安装的依赖：

```powershell
node scripts/bench/team_performance_audit.mjs --out scripts/bench/team_performance_audit.timeline.json
python scripts/bench/team_performance_audit.py --out scripts/bench/team_performance_audit.autopilots.json
```

脚本：[Timeline CPU](team_performance_audit.mjs)、[自动化 HTTP/SQL](team_performance_audit.py)。原始记录：[Timeline JSON](team_performance_audit.timeline.json)、[自动化 JSON](team_performance_audit.autopilots.json)。重跑会覆盖指定输出，可另传 `--out` 路径保留此次样本。

机器：Windows 10.0.26300 x64，AMD Ryzen 5 5600H，12逻辑CPU；Node v24.16.0、TypeScript 5.9.3、Python 3.11.9、SQLAlchemy 2.0.52。Windows机器上还有主代理的工作负载，未固定CPU频率/亲和性，因此中位/p95是本机观测而不是稳定性能门禁。

生产源码快照 SHA256：

- [Timeline](../../client/apps/desktop/src/renderer/features/team/issues/detail/Timeline.tsx)：`3bc9919ff9141f1a8ba75b6f5d741bc941c93e9b0e7cb84442ba6c424980340d`
- [autopilots](../../server/control-plane/awb_cp/team/autopilots.py)：`7f5f039b181431c2ff74db1892d80843ecdefabb1d34362a0908a32270e00271`

## Timeline 方法与数据

不是复制算法：TypeScript AST 从真实文件选择 `coalesceActivities`、其常量/依赖、`timelineBlocks`、`mergeHandoffs`、`reuseGroups`；并直接选择 Timeline 内名为 `replies` 的真实 useMemo 回调，包一层参数注入执行。对提取结果 transpile 后在 Node VM 中运行，无 React/客户端 import。生产文件只读。

计时版本**不带 instrumentation**：25次预热，61批采样；n≤200每批20次，其他每批3次，报每次成本的中位/nearest-rank p95。小数值不是单次 UI 响应分位数，批量会平滑噪声。单独编译 instrumented AST，将真实 `findLast` 回调加计数器、真实数组 spread 的输入加计数迭代器；与未插桩输出 JSON 相等校验。计数是被检查行数/被复制元素数，不是分配字节或CPU指令。

以下每格是 **中位/p95，毫秒**：

| 输入模式 | n=50 | n=200 | n=500 | n=2000 |
|---|---:|---:|---:|---:|
| 回复分散，每根≤10回复 | 0.012/0.026 | 0.031/0.051 | 0.032/0.046 | 0.180/0.296 |
| 回复单热串，n-1回复 | 0.009/0.031 | 0.104/0.143 | 0.357/0.501 | 5.241/6.088 |
| 动态稀疏，8人×4动作、每分钟1条 | 0.041/0.079 | 0.812/1.210 | 5.310/7.356 | 112.916/151.398 |
| 动态密集，同人status、每100ms1条（压力边界） | 0.086/0.183 | 0.352/0.425 | 1.204/1.796 | 9.042/11.757 |
| 稀疏动态，每10条插根评论，真实 timelineBlocks | 0.031/0.084 | 0.050/0.098 | 0.147/0.219 | 0.896/1.188 |

实际操作计数：

| 计数 | n=50 | n=200 | n=500 | n=2000 |
|---|---:|---:|---:|---:|
| 分散回复 spread元素 | 190 | 810 | 2031 | 8173 |
| 热串回复 spread元素 | 1176 | 19701 | 124251 | 1997001 |
| 稀疏动态 findLast谓词 | 1225 | 19900 | 124750 | 1999000 |
| 密集动态 findLast谓词 | 49 | 199 | 499 | 1999 |
| 密集动态 via spread元素 | 1176 | 19701 | 124251 | 1997001 |
| 每10条分段 findLast谓词 | 225 | 900 | 2250 | 9000 |

解释：`findLast` 不是唯一平方来源；密集合并时返回一行但 `details.via` 自身重复 spread。稀疏样本固定8个actor、4类动作（status/priority/title/due date），不是每条都造一个新actor来制造最坏。n是评论数或动态数；分段样本额外增加ceil(n/10)条根评论。2000条稀疏动态跨约33小时。热串/密集样本明确是偏斜压力边界，不表示用户通常这么用。

边界：仅CPU wall-time，不含 React reconciliation/渲染、DOM、Markdown、Virtuoso、浏览器主线程、IPC/请求；不等于UI耗时。回复用新cache测构造，不测useMemo同引用命中、React生命周期；生产有新entries时才重算。未覆盖手工展开、handoff密度等全量Timeline路径。

## 自动化 list 方法与数据

使用现有 [TeamHarness](../../server/tests/team_harness.py)，实际 `GET /team/v1/spaces/{id}/autopilots`，经过真实路由、鉴权、service.list、autopilot_view、_created_via_employee。不复制/替换生产算法。仅fixture用ORM直写，为隔离变量不创建trigger/run/project/订阅者/协作者，所有自动化共用一个synthetic员工/创建者。每个A/V组合新建Harness，3次预热，21次未插桩计时请求（包括TestClient/ASGI/鉴权/序列化，但没有TCP/真实服务部署）。

没有导入 pytest conftest/test_mysql_util；断言dialect是SQLite，不使用环境里的MySQL配置。数据库私有、内存；临时目录由TeamHarness建在系统temp，finally关闭client、dispose engine、cleanup，并断言目录消失。外部socket connect禁止，仅Windows stdlib `socketpair` 的精确调用点允许回环连接供asyncio唤醒；不是HTTP访问lab。本机缺少POSIX常量，仅import前在脚本内补0，不触发POSIX安全路径，不修改产品兼容逻辑。

计数用**独立的一次请求**：SQLAlchemy `before_cursor_execute` 统计总SQL/活动SELECT，`TeamActivity.load` 统计ORM载入事件；通过本次独立engine的JSON解码器识别synthetic marker统计JSON物化，并返回dict子类统计生产generator实际 `.get('autopilot_id')` 次数。SQL事件计数不等于MySQL物理扫描行数；JSON物化不等于Python next检查数量。

A=列表自动化条数；V=空间中**全部员工规则版本行数**（非每条自动化V行）。未匹配行指向synthetic其他/已归档规则，不命中本页；V=0也是有效对照，模拟人创建的自动化。

| A | V | 总SQL | 活动SELECT | ORM载入 / JSON物化 / Python检查 | 中位ms | p95ms |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 0 | 9 | 1 | 0 / 0 / 0 | 12.579 | 14.129 |
| 1 | 100 | 9 | 1 | 100 / 100 / 100 | 13.226 | 16.139 |
| 1 | 1000 | 9 | 1 | 1000 / 1000 / 1000 | 25.965 | 122.689 |
| 10 | 0 | 54 | 10 | 0 / 0 / 0 | 28.208 | 38.869 |
| 10 | 100 | 54 | 10 | 1000 / 1000 / 1000 | 42.207 | 53.803 |
| 10 | 1000 | 54 | 10 | 10000 / 10000 / 10000 | 240.649 | 277.053 |
| 30 | 0 | 154 | 30 | 0 / 0 / 0 | 67.631 | 119.136 |
| 30 | 100 | 154 | 30 | 3000 / 3000 / 3000 | 93.198 | 108.051 |
| 30 | 1000 | 154 | 30 | 30000 / 30000 / 30000 | 598.657 | 806.462 |

早匹配对照：固定V=1000，前A条版本各命中一条列出自动化。SQLite此样本观察到按插入顺序迭代，生产SQL无ORDER BY，因此**不承诺MySQL相同早匹配顺序**。即便如此仍有A×V全量物化：

| A | 活动SELECT | ORM载入 / JSON物化 | Python检查 | 总SQL | 中位ms | p95ms |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1 | 1000 / 1000 | 1 | 10 | 22.395 | 137.802 |
| 10 | 10 | 10000 / 10000 | 55 | 64 | 209.693 | 226.719 |
| 30 | 30 | 30000 / 30000 | 465 | 184 | 594.388 | 760.523 |

命中时还解析 created_via_employee_name，故总SQL多A；这不能误计为活动扫表增长。未命中基线总SQL=4+5A，不是本报告范围内都由_created_via_employee产生。

### MySQL与外推限制

SQLite和MySQL共享真实Python service/SQLAlchemy ORM控制流，足以复现重复SELECT、Python检查、默认缓冲物化；但二者索引计划、JSON驱动/解码、排序、缓存、网络RTT、连接池与并发都不同。本次**不声称已测生产MySQL**，不报告数据库物理扫描行数，不以SQLite绝对耗时给线上容量阈值。A/V只是synthetic规模矩阵，不证明真实空间里已有这些记录。

## 验证范围

两个脚本均完整执行成功，插桩/未插桩输出和A/V计数断言通过；`node --check` 与 Python AST语法检查通过。没有修产品、没有改弱既有测试，故没有新增验收行为/案例编号，也没有运行桌面UI或lab验收。Team侧路径也可由Solo工具访问；本报告测共享函数与HTTP控制流，不按引擎/项目类型区分，因为没有派发真实员工运行。
