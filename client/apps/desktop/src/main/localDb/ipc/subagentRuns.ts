/** Read-only renderer IPC for Kwork-owned durable Subagent records. */
// Modified by the Kwork project.

import { BrowserWindow, ipcMain } from 'electron';
import {
  SUBAGENT_RUNS_CHANGED_CHANNEL,
  type SubagentCapabilities,
  type SubagentProvider,
  type SubagentRunDetail,
  type SubagentRunDetailResponse,
  type SubagentRunStatus,
  type SubagentRunsChangedPayload,
  type SubagentTranscriptPageResponse,
  type SubagentRunsListResponse,
} from '@cindy/maker-shared/subagent-workspace';

import { getActiveDataOwnerPushStamp } from '../../appSessionState.js';
import { isAwbBackedSession } from '../../../shared/awbProfile.js';
import { isEncryptedPayload } from '../../../shared/encryptedPayload.js';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import {
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../../device-link/broadcast-tap.js';
import { createLogger } from '../../logger.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../../security/trustedAppRenderer.js';
import {
  requireEnum,
  requireNonNegativeInt,
  requireObject,
  requireString,
} from '../../utils/ipcValidate.js';
import {
  getSubagentRunDetail,
  getSubagentRunSessionTransport,
  listSubagentRuns,
} from '../subagentRuns.js';

const log = createLogger('subagent-runs-ipc');

const SUBAGENT_PROVIDERS = [
  'claude-code',
  'codex',
  'pi',
] as const satisfies readonly SubagentProvider[];

export function broadcastSubagentRunsChanged(
  payload: SubagentRunsChangedPayload,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  if (ownerScope && !isDataOwnerBroadcastScopeCurrent(ownerScope)) return;
  const hasCapturedScope = ownerScope !== undefined && ownerScope !== null;
  const ownerStamp = hasCapturedScope
    ? ownerScope.ownerStamp
    : getActiveDataOwnerPushStamp();
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && isTrustedAppRendererWindow(window)) {
      try {
        window.webContents.send(SUBAGENT_RUNS_CHANGED_CHANNEL, payload, ownerStamp);
      } catch {
        // One closing renderer must not prevent invalidation of the others.
      }
    }
  }
}

export function broadcastSubagentRunsInvalidated(
  sessionId: string,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  broadcastSubagentRunsChanged(
    {
      sessionId,
      runId: null,
      created: false,
      firstForSession: false,
    },
    ownerScope,
  );
}

/**
 * Is the parent task loaded as a live PI session right now?
 *
 * Injected from the composition root rather than imported, because the storage
 * layer must not reach back into main-level modules (`localDb/ipc/registerAll.ts`
 * wires this up). Absent means "assume it is" — the pre-existing behaviour, so a caller that
 * does not wire this up is unchanged.
 */
type ParentPiSessionLivePredicate = (sessionId: string) => boolean;

let isParentPiSessionLive: ParentPiSessionLivePredicate = () => true;

/**
 * `resume` is only actually available while the parent task is a loaded PI
 * session: the handler resolves `maker.getSession(sessionId)` and refuses
 * otherwise. After a Desktop restart a user can browse a finished run's detail
 * without that session ever being loaded, and the stored projection still
 * advertised `resume: true` — so the sidebar offered a follow-up composer whose
 * every send was guaranteed to fail with UNSUPPORTED_CAPABILITY.
 *
 * Masked on the way out, never in the row: the capability is a property of the
 * current runtime, not of the run, and it comes back by itself on the next
 * detail poll once the task is opened.
 */
function maskUnavailableResume<T extends { status: SubagentRunStatus; capabilities: SubagentCapabilities }>(
  run: T,
  sessionId: string,
): T {
  if (!run.capabilities.resume) return run;
  if (isParentPiSessionLive(sessionId)) return run;
  return { ...run, capabilities: { ...run.capabilities, resume: false } };
}

/**
 * 取一条 Codex 子代理的 harness 原件(任务说明 / 回传结果)。
 *
 * 注入而不是 import:AWB 记录在 Server 上,读它要走 `awb/*` 那条链路,而本层是存储
 * 投影 —— 存储层不反向依赖 main 级模块,由组合根(`registerAll.ts`)注入。
 * 没有注入时保持原样(取不到就是取不到),不报错。
 */
export type CodexSubagentRecordResolver = (input: {
  providerRunIds: readonly string[];
  agentPath?: string;
}) => Promise<{ assignment?: string; returnedResult?: string; assignmentEncrypted?: boolean } | null>;

let resolveCodexSubagentRecord: CodexSubagentRecordResolver | null = null;

/**
 * 用 harness 原件补上 Codex 详情页缺的那两段。
 *
 * Codex 的 Multi-Agent V2 只把子代理活动(四字段)推上协议面,任务说明与回传结果都
 * 不在里面 —— 但它们就在子线程 rollout 的明文记录里,按 threadId 读得到。**只在库里
 * 的值为空时填**:V1 的富卡自带 `description`,不该被回读的记录改写。
 *
 * 读失败一律保持原样:详情页是每秒轮询的读路径,一次取数失败不能把整个详情读判错。
 */
/**
 * 库里已经存着的上游密文不能当正文返回:清掉它,让下面的回填(或留空)接手。
 * 只清 codex 行;claude-code 行不经过这条链路。
 */
function withoutCiphertext(run: SubagentRunDetail): SubagentRunDetail {
  const descriptionEncrypted = Boolean(run.description && isEncryptedPayload(run.description));
  const description = descriptionEncrypted ? undefined : run.description;
  const returnedResult =
    run.returnedResult && isEncryptedPayload(run.returnedResult) ? undefined : run.returnedResult;
  if (description === run.description && returnedResult === run.returnedResult) return run;
  return {
    ...run,
    description,
    returnedResult,
    ...(descriptionEncrypted ? { assignmentEncrypted: true } : {}),
  };
}

async function fillCodexRecord(
  input: SubagentRunDetail,
  sessionId: string,
): Promise<SubagentRunDetail> {
  if (input.provider !== 'codex') return input;
  const run = withoutCiphertext(input);
  if (run.description && run.returnedResult) return run;
  const resolver = resolveCodexSubagentRecord;
  if (!resolver) return run;
  try {
    const transport = await getSubagentRunSessionTransport(sessionId);
    // 记录在 Server 上才谈得上回读。`awb://` 与 `ssh://` 都是 Kwork 托管的项目,
    // 判据用 isAwbBackedSession,不是只看 remoteHostId。
    if (!transport || !isAwbBackedSession(transport.workingDir, transport.remoteHostId)) {
      return run;
    }
    const record = await resolver({
      providerRunIds: run.providerRunIds,
      // 只有 agent path 才配得上收件人(形如 `/root/<name>`)。V1 的 title 是工具名,
      // 拿它去匹配收件人只会白试一次,不如不传、直接走「第一条 agent 消息」。
      ...(run.title?.startsWith('/') ? { agentPath: run.title } : {}),
    });
    if (!record) return run;
    const description = run.description ?? record.assignment;
    // 答复只在子代理收口后才有;运行中读到的那条不算「回传结果」。
    const returnedResult =
      run.returnedResult ?? (run.status === 'running' ? undefined : record.returnedResult);
    const assignmentEncrypted = !description && (run.assignmentEncrypted || record.assignmentEncrypted);
    if (
      description === run.description
      && returnedResult === run.returnedResult
      && Boolean(assignmentEncrypted) === Boolean(run.assignmentEncrypted)
    ) {
      return run;
    }
    const next: SubagentRunDetail = {
      ...run,
      ...(description ? { description } : {}),
      ...(returnedResult ? { returnedResult } : {}),
    };
    // 库里的密文被读到的原文替换后,「已加密」就不再成立。
    if (assignmentEncrypted) next.assignmentEncrypted = true;
    else delete next.assignmentEncrypted;
    return next;
  } catch (error) {
    log.debug('codex subagent record fill failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return run;
  }
}

export function registerSubagentRunsIpc(
  options: {
    isParentPiSessionLive?: ParentPiSessionLivePredicate;
    readCodexSubagentRecord?: CodexSubagentRecordResolver;
  } = {},
): void {
  isParentPiSessionLive = options.isParentPiSessionLive ?? (() => true);
  resolveCodexSubagentRecord = options.readCodexSubagentRecord ?? null;
  const assertTrustedCaller = (event: Electron.IpcMainInvokeEvent): void => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
  };
  ipcMain.handle('local-db:subagent-runs:list', async (event, input: unknown) => {
    assertTrustedCaller(event);
    const body = requireObject(input, 'subagent runs list input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const cursor = body.cursor === undefined ? undefined : requireString(body.cursor, 'cursor');
    const limit = body.limit === undefined ? undefined : requireNonNegativeInt(body.limit, 'limit');
    const page = await listSubagentRuns(sessionId, {
      cursor,
      limit,
      ...(isDeviceLinkInvoke() ? { provider: 'pi' as const } : {}),
    });
    return {
      supported: page !== null,
      runs: (page?.runs ?? []).map((run) => maskUnavailableResume(run, sessionId)),
      ...(page?.nextCursor ? { nextCursor: page.nextCursor } : {}),
    } satisfies SubagentRunsListResponse;
  });

  ipcMain.handle('local-db:subagent-runs:detail', async (event, input: unknown) => {
    assertTrustedCaller(event);
    const body = requireObject(input, 'subagent run detail input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const provider = requireEnum(body.provider, SUBAGENT_PROVIDERS, 'provider');
    if (isDeviceLinkInvoke() && provider !== 'pi') {
      return { supported: false, run: null } satisfies SubagentRunDetailResponse;
    }
    const runIdOrAlias = requireString(body.runIdOrAlias, 'runIdOrAlias');
    const run = await getSubagentRunDetail(sessionId, provider, runIdOrAlias);
    let projectedRun = run ? await fillCodexRecord(run, sessionId) : run;
    return {
      supported: projectedRun !== undefined,
      run: projectedRun ? maskUnavailableResume(projectedRun, sessionId) : null,
    } satisfies SubagentRunDetailResponse;
  });

  ipcMain.handle('local-db:subagent-runs:transcript', async (event, input: unknown) => {
    assertTrustedCaller(event);
    const body = requireObject(input, 'subagent transcript input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const provider = requireEnum(body.provider, SUBAGENT_PROVIDERS, 'provider');
    if (isDeviceLinkInvoke() && provider !== 'pi') {
      return { supported: false, entries: [] } satisfies SubagentTranscriptPageResponse;
    }
    const runIdOrAlias = requireString(body.runIdOrAlias, 'runIdOrAlias');
    const cursor = body.cursor === undefined ? undefined : requireString(body.cursor, 'cursor');
    const requestedLimit = body.limit === undefined ? undefined : requireNonNegativeInt(body.limit, 'limit');
    const limit = isDeviceLinkInvoke()
      ? Math.min(requestedLimit ?? 25, 25)
      : requestedLimit;
    const run = await getSubagentRunDetail(sessionId, provider, runIdOrAlias);
    // 全文子对话由 Pi durable runner 提供逐代次 transcript。AWB 不装载 Pi
    // (本仓无 maker-pi-manager),provider 恒非 'pi',能力门禁直接判不支持。
    void run;
    void cursor;
    void limit;
    return { supported: false, entries: [] } satisfies SubagentTranscriptPageResponse;
  });
}
