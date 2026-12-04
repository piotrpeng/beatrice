/**
 * AWB remote turn-change capture — aligned with local turn-change-set semantics.
 *
 * Local path (turn-change-set/store.ts):
 *   begin → only register pending (no workspace scan)
 *   tool write with known path → captureKnownFileBefore(that path only)
 *   finalize → re-read only touched paths → unified diff
 *
 * AWB previously did full-workspace before/after snapshots on every send, which
 * blocked first-token by 20s+ on imported repos. That is retired.
 *
 * Remote Claude runs on Server cc-mgr; JS hook callbacks cannot cross the RPC
 * boundary, so the daemon runs the equivalent PreToolUse hook itself and ships
 * the preimage back (protocol v5 captureFileChanges). Desktop only does the
 * bookkeeping and the after-read at finalize — no racy mid-turn re-read.
 */

import { createTwoFilesPatch } from 'diff';

import { createLogger } from '../logger.js';
import {
  beginLogicalTurnChangeSetWorkspace,
  ingestRemoteTurnChangeSet,
  type TurnChangeSetWorkspaceLease,
} from '../turn-change-set/store.js';
import type { TurnChangeIncompleteReason, TurnChangeProvider } from '../../shared/turnChangeSet.js';
import { TURN_CHANGE_SET_DIFF_TIMEOUT_MS, TURN_CHANGE_SET_MAX_DIFF_BYTES } from '../../shared/turnChangeSet.js';
import { detectSensitivePath } from '../security/sensitivePath.js';
import { awbAttachmentWorkdir, resolveAwbBackedWorkdir } from '../../shared/awbProfile.js';
import { awbReadFile, parseAwbWorkdir } from './fsBridge.js';
import {
  captureAwbCredentialsContext,
  isAwbCredentialsIdentityCurrent,
  readAwbSessionCredentials,
  type AwbCredentialsContext,
} from './store.js';

const log = createLogger('awb/remote-turn-change');

const MAX_CAPTURED_FILES = 200;
const MAX_CAPTURE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CAPTURE_TOTAL_BYTES = 12 * 1024 * 1024;

interface CapturedAwbFile {
  relativePath: string;
  beforeExists: boolean;
  beforeText: string;
}

interface PendingAwbCapture {
  sessionId: string;
  workdir: string;
  workspaceName: string;
  /** logicalWorkspaceKey：同一工作区的收尾与下一轮开始按它排队。 */
  workspaceKey: string;
  anchorClientId: string;
  /** 落 turn_change_sets 的 provider 归属。 */
  agentKind: TurnChangeProvider;
  createdAt: number;
  generation: number;
  credentialsContext: AwbCredentialsContext;
  workspaceLease: TurnChangeSetWorkspaceLease | null;
  capturedFiles: Map<string, CapturedAwbFile>;
  capturedBytes: number;
  incompleteReasons: Set<TurnChangeIncompleteReason>;
  finalized: boolean;
}

const pendingBySession = new Map<string, PendingAwbCapture>();
const generationBySession = new Map<string, number>();
/**
 * 每个工作区还在读改后内容的收尾。下一轮（同会话排队的消息、或同工作区别的会话）开始前
 * 要等它们读完：否则下一轮已经在写盘，上一张卡会读到下一轮的内容，两轮还会互标并发、都不能撤销。
 * 等的只是收尾的有限次读文件，不是一整轮对话。
 */
const finalizingByWorkspace = new Map<string, Set<Promise<void>>>();

function logicalWorkspaceKey(
  credentials: { nodeId: string; operator: string },
  workdir: string,
): string {
  const server = credentials.nodeId.trim().toLocaleLowerCase('en-US');
  const operator = credentials.operator.trim().toLocaleLowerCase('en-US');
  // ssh:// 项目要先换算成 Server 上的 scratch 工作区名, 否则不同主机上的同名目录
  // (`ssh://a/srv/app` 与 `ssh://b/srv/app`)会撞成同一个逻辑工作区。
  const normalized = awbAttachmentWorkdir(workdir, null) ?? workdir ?? 'default';
  return `${server}\0${operator}\0${parseAwbWorkdir(normalized)}`;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 工具给的目标路径 → 本工作区内的相对路径；不在本工作区里的一律 null（卡片记 outside-workspace）。
 *
 * 绝对路径只认「<data>/operators/<op>/workspaces/<ws>」这棵树：`~/.claude/...`、`/tmp/...`、
 * 同名前缀的 `<ws>-2` 都不是本工作区的文件。误认进来会把工作区外的内容记成改动、撤销时写进项目。
 */
function normalizeWorkspaceRelativePath(workdir: string, targetPath: string): string | null {
  const raw = targetPath.replace(/\\/g, '/').trim();
  if (!raw || raw.includes('\0')) return null;

  let rel: string;
  if (raw.startsWith('awb://')) {
    // awb://<ws>/rel → rel（只认本工作区）
    const rest = raw.slice('awb://'.length);
    const slash = rest.indexOf('/');
    if (slash < 0 || rest.slice(0, slash) !== parseAwbWorkdir(workdir)) return null;
    rel = rest.slice(slash + 1);
  } else if (raw.startsWith('/')) {
    const ws = escapeRegExp(parseAwbWorkdir(workdir));
    const match = new RegExp(`^/(?:[^/]+/)*operators/[^/]+/workspaces/${ws}(?:/(.*))?$`).exec(raw);
    if (!match) return null;
    rel = match[1] ?? '';
  } else {
    // Relative path (Claude often passes cwd-relative).
    rel = raw;
  }
  rel = rel.replace(/^(?:\.\/)+/, '').replace(/\/+/g, '/').replace(/\/$/, '');
  if (!rel || rel.split('/').some((p) => p === '..' || p === '.')) return null;
  return rel;
}

function addIncomplete(pending: PendingAwbCapture, reason: TurnChangeIncompleteReason): void {
  pending.incompleteReasons.add(reason);
}

async function readAwbTextForCapture(
  workdir: string,
  relativePath: string,
  remainingBytes: number,
): Promise<{ exists: boolean; text: string } | TurnChangeIncompleteReason> {
  try {
    const file = await awbReadFile(workdir, relativePath);
    const text = typeof file.content === 'string' ? file.content : String(file.content ?? '');
    const size = typeof file.size === 'number' ? file.size : byteLength(text);
    if (size > MAX_CAPTURE_FILE_BYTES || byteLength(text) > MAX_CAPTURE_FILE_BYTES) {
      return 'file-too-large';
    }
    if (byteLength(text) > remainingBytes) return 'diff-too-large';
    // Reject obvious binary (NUL).
    if (text.includes('\0')) return 'binary-file';
    return { exists: true, text };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    if (code === 'NOT_FOUND' || /not found|no such file|ENOENT/i.test(msg)) {
      return { exists: false, text: '' };
    }
    return 'read-failed';
  }
}

/**
 * Register a product turn for AWB. Does NOT scan the workspace.
 * Mirrors local beginTurnChangeSet: identity only.
 */
export async function beginAwbRemoteTurnChangeCapture(opts: {
  sessionId: string;
  workDir: string | null | undefined;
  anchorClientId: string;
  /** 本次改动集归属的 agent。必填:归属只能由调用方给,猜一个就是把改动记到别的引擎名下。 */
  agentKind: TurnChangeProvider;
}): Promise<void> {
  const workdir = resolveAwbBackedWorkdir(opts.workDir);
  const credentials = readAwbSessionCredentials();
  if (!credentials) {
    log.warn('AWB remote turn-change skipped (no session credentials)', { sessionId: opts.sessionId });
    return;
  }
  let credentialsContext: AwbCredentialsContext;
  try {
    credentialsContext = captureAwbCredentialsContext();
  } catch (err) {
    log.warn('AWB remote turn-change skipped (credentials context)', {
      sessionId: opts.sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const prev = pendingBySession.get(opts.sessionId);
  if (prev) {
    prev.workspaceLease?.finish();
    pendingBySession.delete(opts.sessionId);
  }

  const workspaceKey = logicalWorkspaceKey(credentials, workdir);
  const finalizing = finalizingByWorkspace.get(workspaceKey);
  if (finalizing?.size) await Promise.allSettled([...finalizing]);

  const generation = (generationBySession.get(opts.sessionId) ?? 0) + 1;
  generationBySession.set(opts.sessionId, generation);

  const workspaceLease = beginLogicalTurnChangeSetWorkspace(
    workspaceKey,
    opts.sessionId,
    workdir,
  );

  pendingBySession.set(opts.sessionId, {
    sessionId: opts.sessionId,
    workdir,
    workspaceName: parseAwbWorkdir(workdir),
    workspaceKey,
    anchorClientId: opts.anchorClientId,
    agentKind: opts.agentKind,
    createdAt: Date.now(),
    generation,
    credentialsContext,
    workspaceLease,
    capturedFiles: new Map(),
    capturedBytes: 0,
    incompleteReasons: new Set(),
    finalized: false,
  });
}

/** daemon 侧读到的改前内容,或读不到的原因。 */
export type AwbRemotePreimage =
  | { exists: boolean; text: string }
  | { unreadable: 'file-too-large' | 'read-failed' };

/**
 * 记下 daemon 在节点本地取到的改前内容。
 *
 * 节点上的 PreToolUse 钩子先于工具执行、也先于权限判定(bypassPermissions 一样跑),
 * 所以这里拿到的一定是真·改前内容,不存在跟写盘抢时间的问题。
 */
export function recordAwbRemotePreimage(
  sessionId: string,
  targetPath: string,
  preimage: AwbRemotePreimage,
): void {
  const pending = pendingBySession.get(sessionId);
  if (!pending || pending.finalized) return;

  const relativePath = normalizeWorkspaceRelativePath(pending.workdir, targetPath);
  if (!relativePath) {
    addIncomplete(pending, 'outside-workspace');
    return;
  }
  if (detectSensitivePath(relativePath, { allowEnvTemplates: true })) {
    addIncomplete(pending, 'sensitive-file');
    return;
  }
  // 同一路径多次写:第一次的改前内容才是这一轮的起点。
  if (pending.capturedFiles.has(relativePath)) return;
  if ('unreadable' in preimage) {
    addIncomplete(pending, preimage.unreadable);
    return;
  }
  if (pending.capturedFiles.size >= MAX_CAPTURED_FILES) {
    addIncomplete(pending, 'diff-too-large');
    return;
  }
  if (preimage.text.includes('\0')) {
    addIncomplete(pending, 'binary-file');
    return;
  }
  const bytes = byteLength(preimage.text);
  if (bytes > MAX_CAPTURE_FILE_BYTES) {
    addIncomplete(pending, 'file-too-large');
    return;
  }
  if (pending.capturedBytes + bytes > MAX_CAPTURE_TOTAL_BYTES) {
    addIncomplete(pending, 'diff-too-large');
    return;
  }
  pending.capturedFiles.set(relativePath, {
    relativePath,
    beforeExists: preimage.exists,
    beforeText: preimage.text,
  });
  pending.capturedBytes += bytes;
}

/** Bash / MCP 跑过了:文件系统影响不可预知,卡片标"可能有遗漏"。 */
export function noteAwbRemoteOpaqueWrite(sessionId: string): void {
  const pending = pendingBySession.get(sessionId);
  if (!pending || pending.finalized) return;
  addIncomplete(pending, 'opaque-tool');
}

function createCapturedFilePatch(
  file: CapturedAwbFile,
  afterExists: boolean,
  afterText: string,
): string | null {
  const oldName = file.beforeExists ? `a/${file.relativePath}` : '/dev/null';
  const newName = afterExists ? `b/${file.relativePath}` : '/dev/null';
  const mode =
    !file.beforeExists && afterExists
      ? 'new file mode 100644\n'
      : file.beforeExists && !afterExists
        ? 'deleted file mode 100644\n'
        : '';
  // 整个重写的大文件 Myers 会退化成秒级到分钟级的同步计算，卡住整个主进程：算不完就不内联这个文件
  const body = createTwoFilesPatch(oldName, newName, file.beforeText, afterText, '', '', {
    context: 3,
    timeout: TURN_CHANGE_SET_DIFF_TIMEOUT_MS,
  });
  if (body === undefined) return null;
  return [
    `diff --git a/${file.relativePath} b/${file.relativePath}\n`,
    mode,
    body,
  ].join('');
}

/** 回合结束读 after-image 的并发数：每个文件一次远程往返，串行时改得多就要等好几秒。 */
const AFTER_READ_CONCURRENCY = 4;

async function buildCapturedPatch(pending: PendingAwbCapture): Promise<string> {
  const files = [...pending.capturedFiles.values()];
  let unifiedDiff = '';
  let remaining = MAX_CAPTURE_TOTAL_BYTES;
  // 按批并发读，按原顺序拼 diff；读到的总量累计扣 remaining。
  for (let start = 0; start < files.length; start += AFTER_READ_CONCURRENCY) {
    const batch = files.slice(start, start + AFTER_READ_CONCURRENCY);
    const afters = await Promise.all(
      batch.map((file) => readAwbTextForCapture(pending.workdir, file.relativePath, remaining)),
    );
    for (const [index, file] of batch.entries()) {
      const after = afters[index]!;
      if (typeof after === 'string') {
        addIncomplete(pending, after);
        continue;
      }
      const afterBytes = byteLength(after.text);
      if (afterBytes > remaining) {
        addIncomplete(pending, 'diff-too-large');
        continue;
      }
      remaining -= afterBytes;
      if (file.beforeExists === after.exists && file.beforeText === after.text) continue;
      const nextPatch = createCapturedFilePatch(file, after.exists, after.text);
      if (nextPatch === null) {
        addIncomplete(pending, 'diff-too-large');
        continue;
      }
      if (byteLength(unifiedDiff) + byteLength(nextPatch) > TURN_CHANGE_SET_MAX_DIFF_BYTES) {
        addIncomplete(pending, 'diff-too-large');
        return unifiedDiff;
      }
      unifiedDiff += nextPatch;
    }
  }
  return unifiedDiff;
}

/**
 * Finish the AWB capture after the product turn ends. Only re-reads paths that
 * were preimaged on tool_use (original local semantics).
 */
export function finalizeAwbRemoteTurnChangeCapture(
  sessionId: string,
  terminalState: 'complete' | 'partial',
  providerTurnId?: string | null,
): Promise<void> {
  const pending = pendingBySession.get(sessionId);
  if (!pending || pending.finalized) return Promise.resolve();
  pending.finalized = true;
  pendingBySession.delete(sessionId);
  // 同步登记，调用方 void 掉也不影响下一轮 begin 等到它。
  const run = finalizeCapture(sessionId, pending, terminalState, providerTurnId);
  const inflight = finalizingByWorkspace.get(pending.workspaceKey) ?? new Set<Promise<void>>();
  finalizingByWorkspace.set(pending.workspaceKey, inflight);
  inflight.add(run);
  void run.finally(() => {
    inflight.delete(run);
    if (!inflight.size && finalizingByWorkspace.get(pending.workspaceKey) === inflight) {
      finalizingByWorkspace.delete(pending.workspaceKey);
    }
  });
  return run;
}

async function finalizeCapture(
  sessionId: string,
  pending: PendingAwbCapture,
  terminalState: 'complete' | 'partial',
  providerTurnId: string | null | undefined,
): Promise<void> {

  // 身份闸(operator + node)而非 generation:node token 每 15 分钟续期一次,按
  // generation 判会把跨越续期的长回合整轮丢掉 —— 用户看到的是"明明编辑了,消息
  // 末尾的改动文件列表却是空的"。真换账号才丢:AWB 的 workspace 路径随身份变,
  // 换人之后 after 读到的是另一个账号同名 workspace 的内容,不能落进旧会话。
  if (!isAwbCredentialsIdentityCurrent(pending.credentialsContext)) {
    pending.workspaceLease?.finish();
    return;
  }

  try {
    if (terminalState === 'partial') addIncomplete(pending, 'turn-failed');
    const unifiedDiff = await buildCapturedPatch(pending);
    if (!isAwbCredentialsIdentityCurrent(pending.credentialsContext)) {
      pending.workspaceLease?.finish();
      return;
    }
    const concurrencyReasons = pending.workspaceLease?.finish() ?? [];
    pending.workspaceLease = null;
    const incompleteReasons = [...new Set([...pending.incompleteReasons, ...concurrencyReasons])];

    // Same empty-card filter as local store: no files and only turn-failed /
    // concurrent-workspace → nothing to persist.
    if (
      !unifiedDiff &&
      incompleteReasons.every(
        (reason) => reason === 'turn-failed' || reason === 'concurrent-workspace',
      )
    ) {
      return;
    }

    await ingestRemoteTurnChangeSet({
      sessionId,
      anchorClientId: pending.anchorClientId,
      provider: pending.agentKind,
      providerTurnId: providerTurnId ?? null,
      cwd: pending.workdir,
      createdAt: pending.createdAt,
      terminalState,
      unifiedDiff,
      incompleteReasons,
      // 改前内容来自节点上的 PreToolUse 钩子, 改后内容 finalize 时按同一批路径重读,
      // 与本地捕获同一口径 —— 撤销/重新应用在 Server 侧 git apply 回放。
      // ponytail: 新建文件一律按 100644 记录, 可执行位不参与回放。
      reversibleFormat: 'exact-text-v1',
    });
  } catch (err) {
    pending.workspaceLease?.finish();
    log.warn('AWB remote turn-change finalize failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Drop an unfinished capture (session teardown / replacement). */
export function clearAwbRemoteTurnChangeCapture(sessionId: string): void {
  const pending = pendingBySession.get(sessionId);
  if (!pending) return;
  pending.finalized = true;
  pending.workspaceLease?.finish();
  pendingBySession.delete(sessionId);
}
