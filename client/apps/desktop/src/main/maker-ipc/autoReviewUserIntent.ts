// Modified by the Kwork project.
import {
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  appendAutoReviewUserIntent,
  extractAutoReviewUserIntent,
} from '@cindy/maker-core';
import type { AutoReviewUserIntent } from '@cindy/maker-core';
import { joinChatQuoteTextSegments, parseChatQuoteSegments } from '@cindy/maker-shared/chat-quotes';
import { projectPersistedAgentFacingUserText, readAgentInputReferences } from '@cindy/maker-shared/agent-input-projection';

import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

/** 授权历史行：本地库按 clear / rewind 边界过滤后的同一份投影（listMessagesForAgentHandoff）。 */
export interface AutoReviewHistoryMessage {
  clientId: string;
  role: string;
  content: unknown;
  createdAt?: number;
  agentMeta: Record<string, unknown> | null;
}

/** 澄清卡 / 计划审阅卡的作答：只认 Host 在作答时写入的 { text, acceptedAt }。 */
function interactionAnswer(message: AutoReviewHistoryMessage): { text: string; acceptedAt: number } | null {
  if (message.role !== 'ask_user' && message.role !== 'plan_review') return null;
  const value = message.agentMeta?.autoReviewUserText;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const answer = value as Record<string, unknown>;
  return typeof answer.text === 'string' && typeof answer.acceptedAt === 'number'
    && Number.isFinite(answer.acceptedAt)
    ? { text: answer.text, acceptedAt: answer.acceptedAt } : null;
}

/**
 * 插话同样可能落到刚重连的引擎上（live 没有累积意图）：按本地授权历史恢复。
 * 带资源的插话已显式给出替换意图（含空串），原样沿用；没有 Host 取的作者原文
 * （直连 IPC 插话过不了 Symbol 键）就不恢复，交给引擎按 live 累积裁决。
 */
export async function restoreAutoReviewSteerIntent(
  content: string | ReadonlyArray<{ type: string; [key: string]: unknown }>,
  options: {
    readonly [AUTO_REVIEW_SOURCE_CONTENT]?: unknown;
    readonly [AUTO_REVIEW_USER_INTENT]?: AutoReviewUserIntent;
    signal?: AbortSignal;
  },
  readHistory: () => Promise<AutoReviewHistoryMessage[]>,
): Promise<AutoReviewUserIntent | undefined> {
  options.signal?.throwIfAborted();
  if (options[AUTO_REVIEW_USER_INTENT] !== undefined) return options[AUTO_REVIEW_USER_INTENT];
  const text = options[AUTO_REVIEW_SOURCE_CONTENT];
  if (typeof text !== 'string') return undefined;
  const history = await readHistory().catch(() => []);
  options.signal?.throwIfAborted();
  return restoreAutoReviewUserIntent(history, {
    clientId: '',
    authoredText: text,
    content: typeof content === 'string' || content.every((block) => block.type === 'text')
      ? { text } : [],
  });
}

function parseContent(content: unknown): Record<string, unknown> | string | null {
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      return content as string;
    }
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  return content as Record<string, unknown>;
}

/** 只取用户本人写下的纯文本；带附件 / 引用 / 粘贴区间的内容返回 null，交给下一档判定。 */
export function readAutoReviewUserText(content: unknown): string | null {
  const value = parseContent(content);
  if (typeof value === 'string') return value;
  if (!value || typeof value.text !== 'string') return null;
  if (
    value.quotesEncoded === true ||
    [
      'images',
      'files',
      'mentions',
      'sessionReferences',
      'agentReferences',
      'references',
      'pastedTextRanges',
    ].some((key) => Array.isArray(value[key]) && (value[key] as unknown[]).length > 0)
  )
    return null;
  return value.text;
}

/**
 * 带资源的消息：只有落库正文（或它的 agent 投影）与真正发给 agent 的文本一致时才认用户写的
 * 那段字。@ 引用与引用块去掉引用片段、保留用户自己写的话；粘贴内容是证据而不是指令，一律不认；
 * 附带的会话转录本来就不在 text 里。
 */
export function currentAutoReviewResourceIntent(content: unknown, wireText: string): string {
  const value = parseContent(content);
  if (!value || typeof value === 'string' || typeof value.text !== 'string') return '';
  const text = value.text;
  // Queue admission carries Composer text; direct consumers may already carry
  // its agent-facing projection. Both must match this same persisted envelope.
  if (text !== wireText && projectPersistedAgentFacingUserText(value) !== wireText) return '';
  // Pasted text still lacks a verified authored projection. Structured references,
  // however, have validated spans: discard those spans, not the owner's adjacent request.
  if (Array.isArray(value.pastedTextRanges) && value.pastedTextRanges.length > 0) return '';
  const references = readAgentInputReferences(value.agentReferences, text);
  if (Array.isArray(value.agentReferences) && references.length !== value.agentReferences.length) return '';
  const parts: string[] = [];
  let cursor = 0;
  for (const reference of references) {
    parts.push(text.slice(cursor, reference.start));
    cursor = reference.end;
  }
  parts.push(text.slice(cursor));
  const textOutsideReferences = parts.join('');
  const segments = value.quotesEncoded === true ? parseChatQuoteSegments(textOutsideReferences) : undefined;
  const authoredText = segments ? joinChatQuoteTextSegments(segments) : textOutsideReferences;
  // Composer serializes list structure outside reference/quote spans. A list
  // containing only those resources leaves markers, not a new owner request.
  // Keep all text verbatim if any line still contains actual authored content.
  if ((references.length > 0 || segments?.some((segment) => segment.kind === 'quote')) &&
      authoredText.split(/\r?\n/).every((line) => /^[ \t]*(?:[-+*•]|[1-9]\d*[.)、])?[ \t]*$/.test(line))) return '';
  return authoredText;
}

/**
 * 队列项派发给 auto-review 的「用户原始消息内容」（AUTO_REVIEW_SOURCE_CONTENT）。
 * 自动续跑 / 合成触发 / orca・scheduler・send_to_session 来源都不是用户本人此刻的授权，
 * 返回空串：auto-review 按「本轮无新授权」裁决，而不是把装饰文本当成用户同意。
 */
export function autoReviewSourceContentForQueuedItem(item: AgentInputQueuedMessage): string {
  if (item.autoResume || item.originalSyntheticTrigger !== undefined || item.origin) return '';
  return (
    readAutoReviewUserText(item.persistedContent) ??
    currentAutoReviewResourceIntent(item.persistedContent, item.text)
  );
}

/** 定时跟进排队以来会话或权限 / 计划模式被改：不派发，交给 coordinator 回滚、runner 顺延。 */
export const SCHEDULED_MODES_CHANGED_MESSAGE = 'Scheduled task modes changed before vendor dispatch';

/** 定时跟进落库时由 Host 写下的回执：它是执行上下文，不是用户新给的授权。 */
export const SCHEDULED_CONTINUATION_RECEIPT = { kind: 'scheduled-continuation' } as const;

/**
 * 从本地历史恢复用户本人的授权（会话重建 / 冷启动后 live 引擎没有累积意图时用）。
 * 只认 Host 落库时写下的 agentMeta.autoReviewUserText：助手交接、插件改写、自动续跑、
 * 合成触发与缺少该字段的旧行都不能续期授权，遇到即清空此前累积。
 * 不传 current 用于定时跟进：只恢复原任务里用户写过的话，prompt 本身不算授权。
 */
export function restoreAutoReviewUserIntent(
  history: readonly AutoReviewHistoryMessage[],
  current?: { clientId: string; content: unknown; authoredText?: string },
): AutoReviewUserIntent {
  let intent: AutoReviewUserIntent = '';
  let replayed = false;
  const latest = current ? current.authoredText ?? readAutoReviewUserText(current.content) : null;
  // 卡片先于作答创建；按作答时间排定授权先后。
  const ordered = history.map((message, index) => ({ message, index,
    at: interactionAnswer(message)?.acceptedAt ?? message.createdAt ?? index,
  })).sort((a, b) => a.at - b.at || a.index - b.index);
  for (let index = 0; index < ordered.length; index++) {
    const { message, at } = ordered[index]!;
    if (message.role === 'ask_user' || message.role === 'plan_review') {
      const answer = interactionAnswer(message);
      if (!answer) { intent = ''; continue; }
      // 毫秒级并列无法判断卡片作答是否覆盖了更晚的限制。
      if (ordered.some((entry, other) => other !== index && entry.at === at)) return '';
      if (answer.text) intent = appendAutoReviewUserIntent(intent, answer.text);
      continue;
    }
    if (message.role !== 'user') continue;
    // 定时跟进是 Host 发起的执行，不是用户的新授权；也不能让反复的心跳把中间
    // 用户说过的限制冲掉。认的是受保护的回执，不是 renderer 可改的 origin。
    const receipt = message.agentMeta?.autoReviewUserText as Record<string, unknown> | undefined;
    if (receipt?.kind === SCHEDULED_CONTINUATION_RECEIPT.kind) continue;
    // 已落库的重试是同一条输入，不是第二次授权。
    if (current && message.clientId === current.clientId) {
      if (message.agentMeta?.autoReviewUserText !== latest) return '';
      replayed = true;
    }
    const meta = message.agentMeta;
    const text = meta?.autoReviewUserText;
    // delivery / wire 本身不能证明出自用户：插件改写也是同样的形状。
    if (
      typeof text !== 'string' ||
      !['turn', 'steer'].includes(String(meta?.delivery)) ||
      meta?.autoResume ||
      meta?.contextRebuild ||
      text.startsWith('[UI_ACTION_TRIGGER]')
    ) {
      intent = '';
      continue;
    }
    if (readAutoReviewUserText(message.content) === null) intent = '';
    intent = appendAutoReviewUserIntent(intent, text);
  }
  if (replayed || !current) return intent;
  if (readAutoReviewUserText(current.content) === null) intent = '';
  return latest !== null
    ? appendAutoReviewUserIntent(intent, latest)
    : extractAutoReviewUserIntent('');
}
