/**
 * Codex 子代理的「任务内容 / 回传结果」—— 从 Server 上的 rollout 明文记录里取回来。
 *
 * 背景:codex 的 Multi-Agent V2 只把子代理的 `subAgentActivity`(四个字段:
 * `id` / `kind` / `agentThreadId` / `agentPath`)推上 app-server 协议面,spawn 那条
 * 任务说明根本不进这个通道,所以详情页恒为空 —— 只有 Harness / 模型 / 生命周期活动。
 *
 * 但那条任务说明在本地记录里是**明文**,子线程 rollout 的第一条 `agent_message` 就是它:
 * spawn 侧经 `InterAgentCommunication::new_encrypted(author, recipient, [], message, true)`
 * 落盘,原文写在 `content[].encrypted_content` 里。有些版本(实测 rust-v0.145.0 起)这里
 * 装的是上游加密后的 `gAAAAA…` 密文,本地解不开,读到就当读不出来、不展示。
 * 子线程自己的答复则是同一文件里最后一条 `message role=assistant`。
 *
 * 所以这里只复用**已有**的 transcript RPC(skill 用量统计那条链路),按 threadId 找到子
 * 线程 rollout 取这两个字段:不改 codex、不扩协议、不加 Server 接口。可读范围由 Server 侧
 * `_AGENT_TRANSCRIPT_DIRS` 钉死在 operator 自己的 `$CODEX_HOME/{sessions,archived_sessions}`,
 * 本模块只负责在返回的文件清单里挑文件。
 */

import path from 'node:path';

import { awbListTranscripts, awbReadTranscriptChunk } from './fsBridge.js';
import { isEncryptedPayload } from '../../shared/encryptedPayload.js';
import { createLogger } from '../logger.js';

const log = createLogger('awb/codex-subagent-record');

/**
 * 任务内容只在文件开头,回传结果只在文件尾部 —— 两头各读一段,不整份拽下来:
 * 子线程 rollout 可以很大,而详情页是轮询的。
 *
 * 上限同时是**单次读取的字节数**:任务内容在第一条 agent_message(实测第 10 行),
 * 256KB 足够;回传结果取尾部 512KB,足够覆盖长会话收口时的一屏 prose。
 */
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 512 * 1024;

/**
 * 同一条 thread 的取数节流。详情页每秒轮询一次,列目录 + 读文件都不能跟着跑。
 *
 * 两个字段都拿到之后就永久复用(rollout 是 append-only,任务内容不会再变,答复落地后
 * 也不会再变);只拿到一半或什么都没拿到时按 TTL 重试 —— 运行中的子代理第一次只会有
 * 任务内容,答复要等它收口。
 */
const RETRY_TTL_MS = 10_000;
const CACHE_LIMIT = 256;

/** 一条子代理记录里我们真正用得上的两个字段。 */
export interface CodexSubagentRecord {
  /** spawn 时发给子代理的任务说明(详情页的「任务内容」)。 */
  assignment?: string;
  /** 子代理收口时给出的答复(详情页的「回传结果」)。 */
  returnedResult?: string;
  /** 任务说明只以上游密文落盘,没有可读原文(详情页据此说明原因,而不是留白)。 */
  assignmentEncrypted?: boolean;
}

interface CacheEntry {
  at: number;
  record: CodexSubagentRecord | null;
}

const cache = new Map<string, CacheEntry>();

/** Test-only: 清掉进程内缓存,让每个用例从冷态开始。 */
export function __resetCodexSubagentRecordCacheForTests(): void {
  cache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 这段文本像不像「人写的正文」。
 *
 * 记录文件按 utf-8 + errors=replace 解码,所以真被加密的内容会变成大片 U+FFFD;
 * 上游下发的 `gAAAAA…` 密文是 ASCII,不靠替换字符判断,由 `isEncryptedPayload` 单独拦。
 * 与其把一串乱码当任务内容摆进详情页(比留空更糟:用户会以为子代理收到的就是它),
 * 不如判成「读不出来」并放弃。
 */
function looksLikeText(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  if (text.includes('\u0000')) return false;
  if (isEncryptedPayload(text)) return false;
  let replacements = 0;
  for (const ch of text) {
    if (ch === '\uFFFD') replacements += 1;
  }
  return replacements / text.length < 0.1;
}

/** 渲染后的信封前缀;真正的正文排在它后面。 */
const PAYLOAD_MARKER = 'Payload:\n';

/**
 * 剥掉 `Message Type: …\nTask name: …\nSender: …\nPayload:\n` 信封。
 *
 * 同一个信封有两种落法:正文另走 `encrypted_content`(此时剥完是空串,调用方按
 * 「读不出来」处理),或正文直接跟在 `Payload:` 后面(此时剥出来就是正文本身)。
 */
function stripEnvelope(text: string): string {
  const index = text.indexOf(PAYLOAD_MARKER);
  return (index >= 0 ? text.slice(index + PAYLOAD_MARKER.length) : text).trim();
}

/**
 * 一条 agent 间消息的正文。
 *
 * 优先 `encrypted_content`(V2 spawn 的落法),否则用 `input_text` 剥信封
 * (明文投递的落法)。两条都读不出正文就返回 undefined —— 不把信封本身当内容。
 */
export function agentMessageBody(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const inputTexts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === 'encrypted_content') {
      const value = typeof part.encrypted_content === 'string' ? part.encrypted_content : '';
      if (looksLikeText(value)) return value.trim();
    } else if (part.type === 'input_text') {
      const value = typeof part.text === 'string' ? part.text : '';
      if (value) inputTexts.push(value);
    }
  }
  const stripped = stripEnvelope(inputTexts.join('\n'));
  return looksLikeText(stripped) ? stripped : undefined;
}

function responseItemPayload(line: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // 尾读会从半行开始(Server 只按换行切尾,不保证起点在行首);半行解析失败属正常。
    return null;
  }
  if (!isRecord(parsed) || parsed.type !== 'response_item') return null;
  const payload = parsed.payload;
  return isRecord(payload) ? payload : null;
}

function jsonlLines(content: string): string[] {
  return content.split('\n').filter((line) => line.trim().length > 0);
}

/**
 * 子线程收到的**第一条**任务说明。
 *
 * 认 `agent_message` 而不是 `message`:前者是 agent 之间的投递,后者是模型自己的
 * 对话轮次。已知 `agentPath` 时优先认收件人匹配的那条(父代理后续还会用
 * `send_message` / `followup_task` 再发消息,第一条才是 spawn 的任务)。
 */
export function extractAssignmentFromRollout(
  content: string,
  agentPath?: string,
): string | undefined {
  const wanted = (agentPath ?? '').trim();
  let fallback: string | undefined;
  for (const line of jsonlLines(content)) {
    const payload = responseItemPayload(line);
    if (!payload || payload.type !== 'agent_message') continue;
    const body = agentMessageBody(payload.content);
    if (!body) continue;
    if (wanted && payload.recipient === wanted) return body;
    fallback ??= body;
  }
  return fallback;
}

/**
 * 任务说明是不是只以上游密文落盘。
 *
 * 直连 OpenAI 时,Codex 给多 Agent 工具的 `message` 参数打了 `encrypted: true`,服务端把模型
 * 写的任务说明加密后才返回,Codex 和 Kwork 都拿不到原文;走网关时没有这一步,是明文。
 * 选哪条消息与 `extractAssignmentFromRollout` 同口径:优先发给这个 agent path 的,否则第一条。
 */
export function isAssignmentEncryptedInRollout(content: string, agentPath?: string): boolean {
  const wanted = (agentPath ?? '').trim();
  let fallback: boolean | undefined;
  for (const line of jsonlLines(content)) {
    const payload = responseItemPayload(line);
    if (!payload || payload.type !== 'agent_message') continue;
    const encrypted = Array.isArray(payload.content) && payload.content.some(
      (part) =>
        isRecord(part)
        && part.type === 'encrypted_content'
        && typeof part.encrypted_content === 'string'
        && isEncryptedPayload(part.encrypted_content),
    );
    if (wanted && payload.recipient === wanted) return encrypted;
    fallback ??= encrypted;
  }
  return fallback ?? false;
}

function assignmentFields(content: string, agentPath?: string): CodexSubagentRecord {
  const assignment = extractAssignmentFromRollout(content, agentPath);
  if (assignment) return { assignment };
  return isAssignmentEncryptedInRollout(content, agentPath) ? { assignmentEncrypted: true } : {};
}

/** 子线程收口时给出的答复 = 文件里最后一条 assistant 正文。 */
export function extractReturnedResultFromRollout(content: string): string | undefined {
  let result: string | undefined;
  for (const line of jsonlLines(content)) {
    const payload = responseItemPayload(line);
    if (!payload || payload.type !== 'message' || payload.role !== 'assistant') continue;
    const parts = payload.content;
    if (!Array.isArray(parts)) continue;
    const texts: string[] = [];
    for (const part of parts) {
      if (!isRecord(part) || part.type !== 'output_text') continue;
      const value = typeof part.text === 'string' ? part.text : '';
      if (value.trim()) texts.push(value);
    }
    const joined = texts.join('\n').trim();
    if (looksLikeText(joined)) result = joined;
  }
  return result;
}

/** rollout 文件名形如 `rollout-<时间>-<threadId>.jsonl`,归档后在另一个根下同名。 */
function matchesThreadId(filePath: string, threadId: string): boolean {
  const basename = path.posix.basename(filePath).toLowerCase();
  return basename.endsWith(`-${threadId.toLowerCase()}.jsonl`);
}

async function readRecord(
  threadId: string,
  agentPath?: string,
): Promise<CodexSubagentRecord | null> {
  const listed = await awbListTranscripts('codex');
  if (listed.truncated) {
    log.warn('[codex-subagent-record] transcript list truncated by server cap; lookup may miss');
  }
  const target = listed.files.find((file) => matchesThreadId(file.path, threadId));
  if (!target) return null;

  // 小文件一次读完,省掉第二次往返(头尾各读一次会重复覆盖中间那段)。
  if (target.sizeBytes <= HEAD_BYTES + TAIL_BYTES) {
    const whole = await awbReadTranscriptChunk('codex', target.path, 0, HEAD_BYTES + TAIL_BYTES);
    if (!whole) return null;
    return {
      ...assignmentFields(whole.content, agentPath),
      returnedResult: extractReturnedResultFromRollout(whole.content),
    };
  }

  const head = await awbReadTranscriptChunk('codex', target.path, 0, HEAD_BYTES);
  if (!head) return null;
  const tailOffset = Math.max(HEAD_BYTES, target.sizeBytes - TAIL_BYTES);
  const tail = await awbReadTranscriptChunk('codex', target.path, tailOffset, TAIL_BYTES);
  const record: CodexSubagentRecord = assignmentFields(head.content, agentPath);
  if (tail) {
    const returned = extractReturnedResultFromRollout(tail.content);
    if (returned) record.returnedResult = returned;
  }
  return record;
}

/**
 * 按子线程 id 取这条子代理的明文记录;取不到返回 null(不抛)。
 *
 * 调用方是详情页的读路径,失败必须退化成「照旧没有内容」,不能让一次取数失败把整个
 * 详情读判错 —— 所以这里所有异常都收敛成 null。
 */
export async function readCodexSubagentRecord(input: {
  providerRunIds: readonly string[];
  agentPath?: string;
}): Promise<CodexSubagentRecord | null> {
  const threadId = (input.providerRunIds ?? []).find(
    (id): id is string => typeof id === 'string' && id.trim().length > 0,
  );
  if (!threadId) return null;

  const cached = cache.get(threadId);
  if (cached) {
    // 两个字段都定下来了就是终态:rollout append-only,再读不会变。密文任务也算定下来。
    if ((cached.record?.assignment || cached.record?.assignmentEncrypted) && cached.record.returnedResult) {
      return cached.record;
    }
    if (Date.now() - cached.at < RETRY_TTL_MS) return cached.record;
  }

  let record: CodexSubagentRecord | null = null;
  try {
    record = await readRecord(threadId, input.agentPath);
  } catch (error) {
    // AWB 未配置 / RPC 失败 / 网络抖动都只是「这次取不到」。
    log.debug('[codex-subagent-record] lookup failed', {
      threadId,
      error: error instanceof Error ? error.message : String(error),
    });
    return cached?.record ?? null;
  }

  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(threadId, { at: Date.now(), record });
  return record;
}
