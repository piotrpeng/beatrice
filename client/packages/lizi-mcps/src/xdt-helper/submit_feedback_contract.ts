/**
 * submit_feedback 面向模型的契约 —— 工具名、描述与字段说明/长度限制。
 *
 * 单独成文件是因为它有两个消费方:
 *   1. 本机 / SSH 会话:in-process 的 xdt-helper server (submit_github_issue.ts);
 *   2. AWB 会话:跑在执行节点上的 kwork-helper stdio bundle。
 * 两边看到的工具描述必须逐字一致 —— 模型的行为(何时追问、怎么脱敏、错误码怎么
 * 转告)全靠这段文字约束,分叉了就会出现「同一个 /issue 在两种会话里表现不同」。
 *
 * 这里只放**纯数据**(字符串与数值上限),不放 zod:两个消费方的 zod 大版本不同,
 * 各自用这些常量拼自己的 schema,避免为了共享类型把版本焊死。
 */

import { BRAND_NAME } from '@cindy/maker-shared/branding';

export const SUBMIT_FEEDBACK_TOOL_NAME = 'submit_feedback';

export const SUBMIT_FEEDBACK_DESCRIPTION = [
  `把整理好的用户反馈提交为 ${BRAND_NAME} 的 GitLab 主仓 issue。`,
  '【流程硬约束】',
  '1) 调用前必须先与用户对话澄清,只针对缺失或含糊的信息提问,不要重复已回答的问题,也不要急着调用。bug 至少确认:现象、复现步骤、期望行为、实际行为、复现频率、已尝试的解决办法;feature 至少确认:使用场景、当前痛点或替代方案、期望结果和建议范围。用户不知道的内容标记为未知,不要猜。',
  '2) Bug 和功能建议都遵循最小公开原则:默认概括、泛化用户提供的场景与示例,不要逐字复制用户消息、会话标题、真实姓名、账号、业务内容或其它可识别信息。只有复现问题确实需要且用户明确同意公开时,才保留最小必要片段。Bug 可以主动收集用户提供的错误摘要、经过脱敏的日志片段和必要截图说明,但先解释会公开到 GitLab,取得用户同意后再纳入正文。优先摘要而不是整段原始日志;不要提交令牌、密码、邮箱、个人路径、内部域名、私有代码或与问题无关的文件内容。系统会在确认卡前自动隐藏部分常见敏感信息,但不能识别所有语义隐私,仍要让用户检查最终正文。',
  '2a) 用户明确同意公开脱敏后的客户端相关日志时才传 include_related_logs=true;系统会在正文末尾生成独立的「相关日志」模块(只取本机客户端最近 2 小时的日志,经来源/字段白名单、脱敏和长度限制),不要把本地日志原文直接复制到 body。',
  '3) 本工具被调用后会在 App 内弹出系统确认卡片,用户可以编辑标题/正文并确认或取消;最终提交内容以用户确认的版本为准(返回的 final_title 可能与你传入的不同)。确认前不得创建 issue。',
  `4) ${BRAND_NAME} 官方 Bot 是默认且始终可用的提交身份,不要求用户安装插件或配置 GitLab。不要去找 kwork_helper 或 GitHub。用户确认身份后,提交失败不会静默切换身份。`,
  '5) errorCode 语义: USER_CANCELLED = 用户主动取消了本次提交,如实告知即可,不要换参数自动重试; CONFIRM_TIMEOUT = 确认卡片超时无人响应(用户可能不在电脑前),告知用户可以再说一声重新发起; AUTH_NOT_READY / NETWORK_ERROR / SERVER_ERROR / HOST_NOT_READY = 提交失败,如实转告原因,不存在任何绕过确认、权限或失败的提交途径。',
  '6) 环境信息(客户端版本 / 版本区域 / OS / Harness / 模型 ID / 界面语言)由系统自动附加;作者就是确认卡片显示的官方 Bot——都无需也无法由你填写。',
  `7) 提交成功后告诉用户 issue 编号，并说明可以在 Kwork 左上角菜单的「问题反馈」中查看回复和状态更新。反馈进展每半小时同步一次。不要引导用户去配置 MCP。`,
].join('\n');

export const SUBMIT_FEEDBACK_TITLE_DOC =
  '完整、自包含的 issue 标题,一句话说清问题或诉求(如「自动化任务列表的显示筛选切换后未被记住」)。' +
  '禁止截断正文凑标题,禁止「用户反馈」「一个 bug」这类空泛词。';
export const SUBMIT_FEEDBACK_TITLE_MIN = 8;
export const SUBMIT_FEEDBACK_TITLE_MAX = 120;

export const SUBMIT_FEEDBACK_BODY_DOC =
  'Markdown 正文。bug 优先用「## 现象 / ## 复现步骤 / ## 期望行为 / ## 实际行为 / ## 复现频率 / ## 已尝试」结构;' +
  'feature 优先用「## 使用场景 / ## 当前痛点 / ## 诉求 / ## 建议方案」结构,信息来自与用户的对话。' +
  '默认概括并泛化用户原话、真实场景和示例,不要逐字复制可识别的私人或业务内容。诊断信息只放用户同意公开的、经过脱敏的摘要;缺失信息写”用户未知”或省略,不要编造。' +
  '不要写环境信息(客户端版本 / 版本区域 / OS / Harness / 模型 ID / 界面语言)和提交人——系统会自动附加。';
export const SUBMIT_FEEDBACK_BODY_MIN = 20;
export const SUBMIT_FEEDBACK_BODY_MAX = 4000;

export const SUBMIT_FEEDBACK_TYPE_DOC = 'bug=缺陷, feature=功能建议。决定 GitLab label。';

export const SUBMIT_FEEDBACK_INCLUDE_RELATED_LOGS_DOC =
  '仅在用户明确同意公开脱敏后的客户端相关日志后设为 true;否则不传或传 false。';
