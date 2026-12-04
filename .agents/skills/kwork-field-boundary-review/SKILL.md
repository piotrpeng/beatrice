---
name: kwork-field-boundary-review
description: 审查本仓用户可输入的字段有没有漏掉必填、长度、格式校验，桌面端、管理端、MCP 工具、IM 渠道这几个入口的限制和 Server、数据库列长度是否一致；以及显示用户内容的列表、卡片、表格、标题能不能扛住长文本（截断、溢出、不挤走旁边的按钮、英文文案变长）。用户说「审查字段边界」「查校验和长文本」，提交前自查，或反馈「名字太长把按钮挤没了」「超长内容也能提交」「存进去被截断 / 报错」时使用。默认审当前改动，用户点名时可全量扫某个模式或目录。
---

# Kwork 字段边界审查

只查两类问题：输入校验缺失（必填 / 长度 / 格式 / 各入口一致性），以及长文本把界面撑坏。不做通用代码审查，不点评风格。

## 审查对象

- **默认**：当前工作区改动（`git diff`、`git diff --cached`）；用户给了分支或提交范围就用 `git diff <base>...<head>`。只报告本次改动引入或碰到的问题。
- **全量**：用户说「审查整个仓库」「全量查 Team」时，按下面的地图圈定目录，按模块切片派子 agent 并行扫，每片只返回 finding；主 agent 抽查后合并去重。子 agent 的 prompt 里写明：`grep` 是 ugrep 会漏匹配、`rg` 在子 shell 里静默返回空，拿「搜不到」下结论前换 `grep -rn` 或直接读文件再验。

### 代码地图

| 层 | Team 模式 | Solo 模式 | 两边共用 |
|---|---|---|---|
| 桌面界面 | `client/apps/desktop/src/renderer/features/team/**` | `renderer/` 下除 `features/team` 外的会话、项目、设置等 | `renderer/components/**`、`layout/**` |
| 管理端 | `server/control-plane/frontend/src/pages/teams/**`、`TeamSpacesPage.tsx`、`operators/teamParts.tsx` | 其余页面多为平台管理，两种模式共用 | |
| Server 写接口 | `server/control-plane/awb_cp/team/*.py`（各模块 `@router.post/put/patch`） | `awb_cp/app.py`、`service.py` 等 | |
| 模型可写入口 | `awb_cp/team/tools.py`（数字员工的团队工具）、`team/mcp.py` | `client/packages/lizi-mcps/**` | |
| IM 渠道 | `awb_cp/team/channel_dingtalk.py`、`channel_weaver.py` | | |
| 数据库列长度 | `awb_cp/team/models.py`（`String(n)`，生产 DDL 由 `schema_sql.py` 生成进 `deploy/production/sql/init-schema-control.sql`） | 其余 `control_store.py` 表、桌面本地 SQLite | |

## 清单一：校验缺失

每个用户能自由输入的字段（名称、标题、描述、备注、提示词、URL、编号）逐项查：

1. **Server 是不是最后一道防线**：多数路由直接收 `dict`，长度、必填靠模块里自写的 `_text(raw, field, limit, required=...)` / `_str(...)` 和 `MAX_*` 常量，不靠 Pydantic。查新增或改动的字段有没有走这类函数；没走的，看是不是原样写进了库。只有前端 `maxLength` 不算有校验：MCP 工具、IM 渠道、直接调 HTTP 都绕得过去。
2. **上限和列长度对得上**：Server 的上限 ≤ `models.py` 里该列的 `String(n)`。没有上限或上限比列长，写库时 MySQL 会报错或截断。`Text` 在 MySQL 是 TEXT，上限 65535 **字节**；全局请求体上限是 8 MB（`app.py` 的 `MAX_JSON_BODY_BYTES`），所以 `Text` 列不设上限就能写进超长内容。按字符数设的上限要换算成字节（中文 3 字节、emoji 4 字节），或改用 `models.py` 里的 `_LONG_TEXT`（MEDIUMTEXT）。
3. **超限报错，不静默截断**：`value[:N]` 这种写法不报错，用户存进去的和输入的不一样；密钥、URL、模板这类截断后就失效的字段尤其不行。
4. **各入口一致**：同一字段在桌面端输入框 `maxLength`、管理端表单、`tools.py` 工具参数说明、Server 上限这几处是否一致。前端比 Server 宽时，用户填完点提交才报错；前端比 Server 严时，模型写进去的值在界面上改不动。指出具体差异（例如「桌面端 128，Server 80」）。
5. **必填和空白**：必填字段在 Server 端是否 `strip` 后判空；前端是否禁掉空提交。只有空格的名称算空。
6. **格式**：URL、git 地址、cron、邮箱、标识前缀这类有格式的字段，Server 端有没有校验（参照 `projects.valid_git_url`、`autopilots._validate_cron`）；前端有没有给出提示。
7. **派生值不越界**：Server 拼出来的值（复制后缀「（副本）」、自动标题、拼接的前缀）拼完仍要在上限内，而且先截原值再拼后缀（参照 `workflows.py` 的 `copy_name`），不要拼完整体 `[:N]` 把后缀切掉；撞名时要自动编号，不要直接报冲突。

## 清单二：长文本界面健壮性

每个显示用户内容的位置（名字、标题、描述、标签、频道名、文件名、弹窗和面板标题、下拉选项、面包屑、toast）逐项查：

1. **挤走相邻元素**：flex 行里文本旁边有按钮、图标、计数、时间时，按钮那一侧要 `shrink-0`，文本那一侧要能收缩。带 `truncate` 的元素本身是 flex 子项时自带 `overflow: hidden`，不加 `min-w-0` 也能收缩；`truncate` 落在一层不裁剪的包裹元素里时，包裹元素要 `min-w-0`，否则长文本照样把按钮推出可见区域。文本自己写了 `shrink-0` 又写 `truncate`，两者抵消，要配 `max-w-*` 才会截断。`min-w-[120px]` 这类下限会在窄窗口里挤掉右侧的固定宽度列。
2. **截断与完整内容**：单行用 `truncate`，多行用 `line-clamp-N`；截断后要能看到全文（`title` 属性，或 `components/ui/tooltip.tsx` 的 Tooltip）。管理端是手写 CSS，看 `overflow: hidden` + `text-overflow: ellipsis` + `white-space: nowrap` 是否成套。
3. **撑破布局**：固定宽度的侧栏、卡片、表格列、看板列里，没有空格的长串（URL、路径、英文长词、连续数字）要有 `break-all` / `break-words`，否则横向溢出。
4. **英文文案**：同一位置切到英文后按钮文字、标签、表头通常更长；按钮组、Tab、表头要能换行或截断，不能重叠。
5. **用户自己起的名字**：成员、数字员工、小队、空间、项目、频道的名字都可能到上限长度，按上限长度想一遍每个显示它的地方。

## 判断原则

- 先确认是不是用户能自由输入的内容。枚举、系统生成的 ID、固定文案没有长度风险，不报。
- 每条 finding 指到 `文件:行号`，写清会出什么事，给最小修法。说不清具体风险的不报。
- 同一个问题在多处重复（例如各模块的 `_text` 都漏了 strip），合并成一条，列出全部位置。
- 拿不准界面会不会坏时，可以用 `kwork-ui-prototype` 在本机 dev 上把文本换成超长内容实测，不要靠猜。

## 输出格式

```markdown
1. [校验缺失/界面健壮性] <标题>
   <file>:<line>
   <具体问题：哪个字段、哪个入口、缺什么，或长文本会造成什么后果。>
   建议：<最小修法。>
```

全量审查时按「严重 / 一般 / 轻微」分组：能写进超限数据、导致报错或丢数据的算严重；用户能看到界面坏掉的算一般；只是缺 tooltip 这类的算轻微。没有问题时写：

```markdown
未发现校验缺失或长文本相关的界面健壮性问题。
```

## 什么时候问用户

- 拿不准某字段业务上要不要必填、上限该是多少。
- 各入口限制不一致，但不确定哪一侧是期望值。
