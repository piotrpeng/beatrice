# 0030. 团队里的名字、头像按 id 从字典取，显示列一改就全量重取

日期：2026-11-04

## 状态

已采纳（用户 2026-11-04 拍板：「我要保证类似的快照 / 缓存问题在当前项目的任何地方都不再发生」）。

## 背景

用户改了数字员工的头像，项目列表等页面仍显示另一张。原因有三类，都是「同一个东西在不同页面读不同的数据源」：

- **字典没挂上**：团队字典（`issues/catalog.tsx`）由各页面自己包 Provider，9 个页面没包，`useIssueCatalog()` 静默返回空字典，
  头像退回按名字哈希挑的那张。
- **接口快照**：服务端在几十个接口里带着别的对象的显示字段（`employee_avatar`、`leader_avatar`、`employee_name`、
  `issue_title`、`owner_name`……），只有恰好被对应实时事件失效的那几份缓存会跟上。
- **自建缓存**：员工资料卡、提及悬停卡各有一份 30 秒的模块级缓存，收不到实时事件。

## 决定

**1. 字典挂在外壳上，拿不到就报错。** `SpaceCatalogProvider` 只挂在主窗口 `TeamLayout` 和独立任务窗口
`TeamIssueWindowLayout` 上，页面不再自己包；不在 Provider 里调 `useIssueCatalog()` 直接抛错。

**2. 成员 / 数字员工 / 小队的名字和头像按 id 从字典取。** 团队页面画「谁」一律用 `ActorAvatar`（带链接、悬停卡）或
`ActorFace`（只画），两者 `type`、`id` 必填；字典里查不到（已删除、已移出空间）才用传进来的名字 / 头像。
团队页面上凡是显示成员 / 数字员工 / 小队名字的地方（列表行、表格列、运行记录、资料卡字段），名字前都带头像；只在一句话里提到名字的（提示文案、失败原因句）不加。
接口里不再带别的对象的头像（删掉 `employee_avatar`、`target_avatar`、`leader_avatar`，以及小队成员、用量、触发器预览、
Skill 使用者里的 `avatar`），只有对象自己的记录带自己的头像。

**3. 显示列一改就发 `display:changed`。** 服务端在写库这一层（`core._publish_display_changes`，SQLAlchemy `before_flush`）
检查：任何对象的 `name` / `title` / `avatar` / `icon` / `display_name` 真的变了，就给它所在的团队空间发一条
`display:changed`（成员资料发给他所在的每个空间）。前端（`query/realtime.ts`）收到后 1 秒内合并成一次，把除流式运行消息以外的
全部缓存标过期，在看的立刻重取。接口里剩下的名字 / 标题快照（`employee_name`、`issue_title` 等）因此不用逐个登记刷新规则，
以后新加的也自动覆盖。

**4. 服务端数据只缓存在 `teamQueryClient`。** 不另起模块级缓存；员工资料卡、提及卡片、任务提及 chip 改用和详情页同一份
react-query 缓存（`employeeDetailOptions`、`issueDetailOptions`、`projectDetailOptions`）。

## 守护

- 客户端契约测试 `features/team/__tests__/actorAvatarContract.test.ts`：团队页面里直接 `<Avatar kind="employee|member|squad">`、
  `ActorAvatar` / `ActorFace` 缺 `type` 或 `id`、页面自己挂字典 Provider、新增名字带 `cache` 的模块级 Map，都会失败。
  例外各自写了原因：本人账号头像（`ModeSwitcher` 在 Solo 也用、`SettingsPage`）、新建空间引导页（在外壳外）、模板里自带的员工 / 小队定义（`TemplateDetail`，不是空间里的对象）、
  本地偏好 / 编号映射 / 编辑器高亮这类不是服务端数据的缓存。
- 服务端 `tests/test_team_display_changed.py`：真改了才发、发到对的空间、回滚不发。

## 代价

- 显示列改动后，当前页面在看的数据会整体重取一次。改名、换头像、改标题都是人手动做的，频率低；对话自动起标题也只在新对话
  第一次出现。
- 只管经团队会话（`ctx.session()`）写库的路径。管理端直接改账号显示名不发这条事件，成员要等下次进入页面或重连才看到。

## 对 Solo 的影响

无。Solo 没有团队字典和数字员工；Solo 侧栏账号卡、模式切换器取的是登录资料，`components/avatar/Avatar` 的画法不变。
