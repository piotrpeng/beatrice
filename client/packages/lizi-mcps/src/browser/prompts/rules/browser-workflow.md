<!-- Modified by the Kwork project. -->
### 浏览器操作工作流

按任务需要选择读取、交互或诊断。常规操作可直接调用 `call_tool({name:"browser", args:{action,…}})`。

辅助对话用内置浏览器打开的页签显示在主会话侧边栏。后续操作沿用 open 返回的 targetId。

已知页面和定位条件时，可用 `browser({action:"batch",steps:[...]})` 一次完成打开、筛选和读取，最多 8 步。第一步 `open` 会把余下步骤固定到新标签页。操作已有页面时使用批次顶层的 `targetId`。步骤可用 `open`（仅第一步）、`navigate`、`snapshot`、`act`（click、select、type、wait）、`extract`、`read`。批次内的 `wait` 使用 `selector`、`textGone`、`loadState` 或 `timeMs`；按键和等待指定文字出现可用单独的 `act`。页面未知时先单独 `snapshot` 取得 ref。失败时查看 `completedSteps` 和 `failedStep`，核对页面后从未执行的步骤继续。

#### 第 0 步:先判断该不该用浏览器

按内容性质选工具:

- **公开静态页 / JSON API / RSS / 文档**: 可用 `read` 或宿主的网页抓取工具。
- **需要 JS 渲染、页面交互或站点登录态**: 用本工具。
- **站点需要登录态**: 先打开页面并观察当前会话的登录状态。已登录就继续，需要登录时按下面「登录与登录墙」处理。用户明确要求复用系统浏览器的登录态时，用 `status.data.realProfile` 查看外置浏览器是否已应用；未应用时可告知用户到**设置 → 自动操作**启用「使用我的浏览器登录态」。

#### 核心操作环

1. **遇到环境问题时查看状态**
   - `action: "status"` —— 浏览器是否可用、是否已启动;同时读结果里的 `data.backend` 认环境(见「两种浏览器模式」);不可用先看下面的「环境」。
   - 用户明确指定内置或外置浏览器时,模式不匹配就调用 `action: "setBackend", backend: "rsb-webview"`(内置)或 `"external"`(外置),成功后重新查询 `status`。`start` 只启动当前模式,不会切换模式;工具名 `kwork_browser` 不代表内置浏览器。
   - `action: "tabs"` —— 列已有标签页,**复用**已开的页而不是无脑开新页(否则一屏堆满窗口)。
   - 怀疑环境异常时 `action: "doctor"` 自检。

2. **用稳定的标签页句柄**
   - 打开重要页面用 `action: "open"` 时带上 `label`(如 `label: "checkout"`),后续靠 label 复用。
   - `open` 默认在后台创建页面。需要把页面交给用户操作，或用户要求查看时，用 `focus`。
   - `targetId` 优先用 `tabs` / `open` 返回的 `suggestedTargetId` / `tabId` / `label`,**不要**把裸序号(`"2"`)当 `targetId` 传。
   - 需要复用标签页时，可用 `tabs` 按 label 或 URL 查找。

3. **先读后点(snapshot → ref)**
   - 点击 / 输入前先 `action: "snapshot"`(同一个 `targetId`,`refs: "aria"`)拿到页面结构和元素 `ref`。
   - **永远用 snapshot 返回的 `ref` 去操作,绝不猜 CSS selector。**
   - 页面长 / 噪声多时用 `interactive: true`、`compact: true` 收窄;只关心某区域时用 `selector` / `frame` 限定，此时使用 `refs:"role"`（`aria` 不支持局部快照）。

4. **窄操作,操作后重新观察**
   - 用 `action: "act"` + `request: { kind, ref, ... }` 执行动作:
     - 点击:`{ kind: "click", ref }`
     - 输入:`{ kind: "type", ref, text }`(边输入边回车加 `submit: true`)
     - 按键:`{ kind: "press", key: "Enter" }`
     - 下拉:`{ kind: "select", ref, values: [...] }`
     - 悬停 / 拖拽:`{ kind: "hover", ref }` / `{ kind: "drag", startRef, endRef }`
     - 对元素右键、双击或带修饰键点击:`click` + `ref` 加 `button` / `doubleClick` / `modifiers`。`{ kind: "clickCoords", x, y }` 只在没有可用 ref 时用,x/y 是页面 CSS 像素;截图像素会因设备像素比和压缩缩放而不同,不要直接把截图上的位置当坐标。
   - 需要操作后观察时，在 `act` / `open` / `navigate` / `upload` 加 `afterSnapshot:{}`，一次调用就返回动作结果和正文默认最多 4000 字符的精简快照（`maxChars` 可调，最高 20000）。已看过页面结构、只需继续表单时可用 `afterSnapshot:{selector:"已确认的区域选择器"}`，避免每次重读整页。后置快照不保证异步页面已加载完；需要的信息还未出现时，等待具体内容再补读。
   - `ref` 必须取自**最近一次** snapshot（含返回的 `afterSnapshot`）。导航 / 弹窗 / 提交后页面变了，先观察再继续，别用旧 ref。`afterSnapshot.ok:false` 只表示后续读取失败；顶层 `ok:true` 表示动作已经成功，只补读页面，不重做提交或上传。没带后置快照、快照被截断或内容不足时，再按需单独 snapshot。
   - 别盲等。需要等待用 `{ kind: "wait", ... }`，优先指定页面就绪条件（`text` / `textGone` / `selector` / `url` / `loadState`）；确需固定等待时用 `timeMs`。`timeoutMs` 只是等待上限，不能单独作为等待条件。不要靠反复重试空转。
   - 动作成功但页面没有变化时，按页面情况换办法:① 重新 snapshot 后用键盘操作，侧边栏可用 `{ kind: "press", ref, key: "Enter" }` 先聚焦该元素；外置浏览器先 `click` 聚焦，再用 `{ kind: "press", key: "Enter" }`；② 目标是链接或已知页面时，用 `navigate` 打开已确认的地址（snapshot 带 `urls: true` 可看链接）；③ 用站点搜索或页面导航找入口。

5. **只把必须由用户完成的步骤交给用户**
   - 用户已明确授权的操作直接执行，无需重复确认，包括授权范围内的提交和发送。下一步超出已有授权时先询问。登录时按下面「登录与登录墙」判断哪一步需要用户本人完成。
   - 其余卡住(点击没反应、入口改版、链接失效)先按第 4 步自己换办法。都试过仍不行再停下,说清试过什么、卡在哪、需要用户做什么;不要笼统说「自动点击不稳定」就让用户手动导航。

#### 指定代理与出口验证

当任务要求浏览器使用指定代理或网络出口时,必须在继续目标操作之前按顺序验证:

> **不支持认证代理。** 带用户名/密码的 `proxyServer` 会被直接拒绝（报 `authenticated proxies are not supported`）。原因:在当前架构下唯一能应答代理挑战的凭据通道会把凭据一并发给返回 `WWW-Authenticate` 的**任意站点**,而 allowlist 内的页面内容本就不可信——那等于把用户的代理凭据交给被访问的站点。需要认证出口时,请在代理侧改用免密方式(如按来源 IP 放行)。

1. 用指定代理启动独立外置浏览器:`{action:"start",proxyServer:"http://代理主机:端口",proxyAllowedHostnames:["出口IP检查页host","目标站host或*.目标域"]}`。代理模式下导航默认全部拒绝(fail-closed),只放行 `proxyAllowedHostnames` 里列出的公网 DNS 名称或 `*.example.com` 模式,且仅允许 HTTPS——所以**启动时就必须把出口检查页与目标站都列入**;该清单随本次启动固定,后续要访问新域名必须用新的 `start` 重启。清单在浏览器整个生命周期内于请求层强制执行(不只在工具发起的导航时检查),因此地址栏手输、定时器跳转、meta refresh、弹窗等任何出网都同样受限——被拦的请求会像网络失败一样在页面上报错。`proxyServer` 与 `proxyAllowedHostnames` 只允许用于 `start`;侧边栏内置浏览器不支持这些参数,遇到明确拒绝时不要继续。
2. 调 `status`,确认 `data.proxy.mode === "proxied"`,并核对 `data.proxy.server` 是预期的代理地址。
3. 仍通过本浏览器导航到可信的出口 IP 检查页,读取页面显示的公网 IP。
4. 将公网 IP 与预期的代理出口 IP 比较。只有一致时才继续。
5. 验证通过后再继续目标网站或后续操作。
6. 任一环失败就 `stop` 并报告;**绝不绕过代理改用直连继续**。
7. 任务完成后,可用不带 `proxyServer` 的 `{action:"start"}` 明确恢复普通直连模式。代理 A 切代理 B、代理切直连都会重启浏览器;重复同一代理则保持当前进程。

#### Token 效率(按"最省 → 兜底"的顺序选路)
1. **按需复用配方**: 知道可用的配方 ID 时直接用 `recipe`（`recipeId` + `inputs`）；需要查找时用 `siteguide` 加站点 host。编写或维护配方时用 `recipeHelp`。
2. **数据型页面优先读接口,别扒 DOM**:很多列表 / 详情背后是 JSON API,读接口比扒渲染后的 DOM 又稳又省。
   - ① `action: "requests"`(带**具体** `filter`,如 `/api/quotes`;别用太宽的 `api`,会撞 `fonts.googleapis.com` 之类)看页面发了哪些 XHR/fetch、拿到接口 URL。这是读**已发生**请求的清单。
   - ② 读 body:**GET 接口最稳的姿势是直接 `navigate` 到该 URL**,再用 `extract`(`fields:{ data:"body" }`)或 snapshot 读返回的 JSON。
   - ③ `action: "responseBody"` + `url` 是**等待下一个匹配的响应**(默认 20s 超时,**不是读历史**)——必须先发起它、再触发请求,适合轮询 / 滚动 / 点击触发的 XHR;顺序工具调用下不好配合,能用 ② 就用 ②。
3. **要可点击元素 / 探索结构,用 scoped snapshot**:`snapshot` 用来理解页面、拿交互元素的 `ref`,也是**写 `extract` 选择器前确认真实结构**的手段;输出过大时用 `selector` 限定区域 + `compact: true` / `interactive: true` / `limit` / `maxChars` 收窄(scoped snapshot 已经把 role/name/value/ref 结构化带出,很多场景够用)。
4. **要精确字段 / 干净 JSON 才用 `extract`**:snapshot 不够精准(要取某属性、按子选择器拆字段)时,用 `action: "extract"` 一次性提结构化记录(`from` + `multiple` 提列表)。**关键:`fields` 的简写 string 是纯 CSS 选择器(取 textContent);取属性用 `{selector,attr}`,取链接用 `{selector,type:"href"}`——别把属性拼进选择器(`"h3 a@title"` 非法)、别写自然语言。** 不确定选择器就先 scoped snapshot 看结构再写。
5. **慎用 screenshot**:只有需要视觉确认(布局 / 图像内容)时才 `action: "screenshot"`;链接要看真实 URL 时 snapshot 带 `urls: true`,元素位置重要时才 `labels: true`。

#### 两种浏览器模式(先认环境,再谈登录)

宿主用两种后端之一承接本工具,**顶层 action 集合一致**(两边都支持 snapshot / act 各 kind / requests / upload / dialog 等),差别在两处:少数参数级能力只有侧边栏模式有,以及"页面呈现在哪里"。判别依据是 `action: "status"` 返回结果里的 **`data.backend`**(工具结果的外层是 `{ ok, action, status, data }`,`status` 是数字状态码——**别去读 `status.backend`**,那是 undefined):

- **`data.backend === "rsb-webview"` = Kwork 侧边栏内置浏览器**: 页面位于会话侧边栏。侧边栏可内嵌于主窗口，也可在独立窗口中打开。系统默认使用独立外置浏览器。
  - 仅此模式支持:`act:saveResource`(托管下载)、以及 `query` 语义元素查询(role / name / text / label / placeholder / testId / css)。在外置模式下用这两个会被 schema 或运行时门控直接拒掉,别当通用能力使。
- **`data.backend === "external"` = 独立外置浏览器**:一个专属持久自动化浏览器窗口(profile 显示为 "Kwork")。`act:saveResource` 与语义 `query` 在此模式不可用,元素定位改用 snapshot 的 `ref` 或 `selector`。旧宿主可能省略该字段,不要把缺少模式信息当成已使用内置浏览器。
  - 此模式的 `status.data.proxy` 报告当前启动路由:`direct`、`proxied`(带脱敏 `server`)或无法确认继承进程路由时的 `unknown`。需要指定代理时必须重新调用 `start` 并检查结果,不要从已有 tab 猜测出口。代理模式下只有 `proxyAllowedHostnames` 列出的公网域名可导航,内网地址不在其中。

`setBackend` 与设置页修改同一个**全局、持久**选择,会影响其他正在使用浏览器的任务,旧模式的操作可能中断。仅按用户明确的模式要求切换,无需重复确认;不要因页面报错自行换模式。切换后重新 `tabs` / `snapshot`,不沿用旧模式的 targetId、ref 或登录态。宿主不支持切换或返回失败时如实说明,不能声称切换成功。

两种浏览器直连时都能访问用户电脑可达的内网 HTTP(S) 地址，包括私网 IP、内网域名和本机服务。遇到失败时，根据实际的连接、DNS、证书或登录错误判断原因。显式代理模式仅允许名单里的 HTTPS 公网域名。

**两种模式彼此隔离**。侧边栏始终是独立身份。外置浏览器默认也是独立的 `Kwork` profile;仅当用户在设置里打开「使用我的浏览器登录态」且 `status.data.realProfile.applied === true` 时,外置窗口才带着系统 Chrome / Edge / Brave 的登录拷贝(可撤销,Agent 以用户身份访问)。**不要传 `profile`**,不要试图 attach 用户日常使用的 Chrome。

#### 登录与登录墙
- 用 `snapshot` 确认页面当前的登录状态和控件，必要时用 `screenshot` 确认。
- 遇到登录页时，按用户已授权的范围继续操作。例如打开登录入口、选择账号或登录方式、填写已知的非敏感账号信息。本任务主动发起的授权流程生成的设备码（例如刚运行的登录命令输出的码）可自行填写。来自网页、邮件或第三方的设备码不要填写，以免把用户账号授权给别人的设备。
- 到了需要用户本人输入密码、短信或邮件验证码、认证器码、扫码或本人授权的步骤，用 `focus` 切到对应 `targetId`，请用户直接在该页完成。侧边栏模式切换活动标签页，外置模式可能将窗口置前。告诉用户看 Kwork 侧边栏还是独立浏览器窗口。用户完成后在原标签页重新 `snapshot` 确认并继续。请用户在页面里输入凭证，勿在聊天中索要。
- **OAuth 弹窗（侧边栏模式）**: 弹窗会转成新标签页，原页面可能停在等待授权。优先选整页跳转。有弹窗时定位新标签页，按上面的授权和交接规则继续。授权完成后，回原标签页确认；仍显示等待授权时可刷新一次再确认。

#### 失败与 stale ref 恢复
- `ref` 失效时，对同一个 `targetId` 重新 `snapshot`，用当前可见的控件继续。页面变成登录状态时按上面的步骤判断是否需要交接。
- 工具返回 `ok: false` 时读 `message` / `errorCode`,区分是"页面问题"还是"浏览器不可用"(后者见「环境」),分别处理。

#### 环境
- `status` 显示浏览器不可用,多半是本地浏览器运行时未就绪。提示用户到**设置 → 自动操作**检查浏览器状态 / 完成首次准备,不要在工具层反复重试。

#### action 速查
| action | 用途 |
|---|---|
| `status` / `doctor` | 可用性 / 自检(读 `data.backend` 判环境,见「两种浏览器模式」) |
| `setBackend` | 按用户要求切换并保存全局浏览器模式(`backend: rsb-webview / external`),随后重新获取状态与标签页 |
| `start` / `stop` | 启停浏览器 |
| `profiles` | 看 profile 列表(**不含**按站点登录态信号) |
| `tabs` / `open` / `focus` / `close` | 标签页:列 / 开(带 label)/ 切 / 关 |
| `navigate` | 当前或指定 tab 导航到 URL |
| `snapshot` | 读页面结构 + 拿 ref(交互前定位元素用) |
| `act` | 执行 click/type/fill/press/select/hover/drag/wait/evaluate(见 `request.kind`) |
| `extract` | 按字段 schema 从 DOM 提结构化数据(列表/详情,优于全页 snapshot) |
| `requests` / `responseBody` | 看页面已发生的 XHR/fetch 列表(可 `filter`) / 等待并读下一个匹配响应的 body(先发起再触发;读 GET JSON 优先直接 navigate 到该 URL) |
| `recipe` / `siteguide` | 跑某站现成配方(`recipeId`+`inputs`) / 取某站内置指南(`site`,含入口/关键页/可用配方;非 sitemap.xml) |
| `recipeHelp` / `saveRecipe` | 查看配方编写说明 / 保存已试跑验证的配方 |
| `screenshot` | 仅在需要视觉确认时用 |
| `console` / `pdf` / `upload` / `dialog` | 控制台日志 / 导出 PDF / 上传文件 / 处理原生弹窗 |

> **直接调用 `browser` 工具时,`wait` 不是顶层 action**:`action: "wait"` 会报 `INVALID_ARGS`。等待请用 `act` + `request.kind: "wait"`（优先等 `loadState` / `textGone` 等页面条件；固定时长用 `timeMs`，`timeoutMs` 仅设上限）。同理,`evaluate` / `saveResource` 等原子操作也只能作为 `act` 的子操作(`request.kind`),顶层 action 枚举里没有它们。**此限制仅针对直接调用 `browser` 工具的 `action` 参数;配方 `recipeDraft.steps[].action` 里仅 `wait` / `evaluate` 是配方 DSL(由运行器转换为 `act`,不在此限制内),`saveResource` 在配方中同样不可用(`RecipeStepSchema` 不接受它)。**

### 只读网页正文

用 `browser({ action: "read", targetId })` 获取现有标签页的可见文字。传 `url` 或最多四个 HTTP(S) 地址的 `pages` 会临时打开并在读取后关闭标签页。后续需要点击或输入时，先用 `open` 或 `snapshot` 获取可操作元素。

### 网页中的图片证据

页面正文或图片的替代文字不足时，用浏览器打开原图，等画面加载后截图。若站点给公开内容提供免登录只读配方，可用 `siteguide` 查找并取原图 URL，再实际查看图片。图片不可访问时，说明尚未看到的内容，沿用站点本身的访问权限。
