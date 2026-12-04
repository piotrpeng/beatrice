// Modified by the Kwork project.
import type { AgentKind, Session, SessionMeta } from '@cindy/maker-core';

import { claudeResumeSessionId, isAwbBackedSession } from '../../shared/awbProfile.js';
import {
  dbToMakerAgentKind,
  type MakerAgentKindWire,
} from '../../shared/agentKindConversion.js';
import { defaultModelFor } from '../scheduler-host/model-defaults.js';
import { getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { markOrcaMcpHydratedIfNeeded } from '../maker-ipc/orcaMcpHydrationCache.js';
import { preparePersistedOrcaSessionStart } from '../maker-ipc/orcaSessionStartOptions.js';
import type { MakerSessionCreateOpts } from '../maker-ipc/sessionRequest.js';
import { wireSessionToIpc } from '../maker-ipc/register.js';
import { hydrateSessionProvider } from '../maker-host/session-provider-store.js';
import { readSessionModelFromDb } from '../maker-host/session-storage.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { getAwbModelIdsSnapshot } from '../awb/modelCatalogSnapshot.js';
import { reconcileSessionModel } from '../awb/reconcileSessionModel.js';
import { liveSessionNeedsModelRebuild } from '../awb/sessionModelStale.js';
import type { SessionLike } from './types.js';

interface GoalSessionRestoreMaker {
  getSession(sessionId: string): SessionLike | undefined;
  closeSession(sessionId: string): Promise<void>;
  getSessionMeta(sessionId: string): Promise<SessionMeta | null>;
  createSession(opts: MakerSessionCreateOpts): Promise<Session>;
}

interface GoalSessionRow {
  providerId: string | null;
  remoteHostId?: string | null;
  workingDir?: string | null;
  model?: string | null;
  /** DB 形态('cc' | 'codex' | 'pi' 等,见 agentKindConversion) —— meta 缺失时按会话
   *  实际引擎恢复,不能假定 claude-code。 */
  agentKind?: string | null;
}

/** Injectable seams keep the dormant-session restore ordering deterministic in tests. */
export interface RestoreGoalSessionDeps {
  maker: GoalSessionRestoreMaker;
  warn(message: string, meta: Record<string, unknown>): void;
  getSessionRow?: (sessionId: string) => Promise<GoalSessionRow | null>;
  hydrateProvider?: (sessionId: string, providerId: string | null) => void;
  prepareOrcaStart?: (sessionId: string, opts: MakerSessionCreateOpts) => Promise<boolean>;
  markOrcaHydrated?: (sessionId: string, opts: MakerSessionCreateOpts) => void;
  wireSession?: (session: Session) => void;
  /** 读会话表里的模型（用户切模型只写表）；测试注入。 */
  readSessionModel?: (sessionId: string) => Promise<string | null>;
  /** 模型目录快照；测试注入。 */
  catalogIds?: (agentKind: AgentKind) => string[] | null;
}

function isAwbProviderId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.trim() === 'awb-server';
}

/**
 * 按引擎取 Server 上的 resume 标识:Claude 是 `--resume` uuid,codex 是 app-server
 * 的 threadId,两条不通用。
 *
 * 必须分流的第二个理由更隐蔽:这一步会先于 attach 把 Server 会话行建出来,建行时
 * 写死的 engine 决定了该会话此后每一轮 token 记在谁头上 —— 不分引擎地走 Claude
 * 那条,休眠的 Codex 目标恢复后所有用量在管理端都算成 Claude,且不报错。
 *
 * pi 在 Server 上没有 resume 通道,一律不建行。
 */
async function resolveAwbResumeIdForEngine(
  agentKind: MakerAgentKindWire,
  sessionId: string,
  workingDir: string,
  localSdkSessionId: string | null,
): Promise<string | undefined> {
  if (agentKind === 'pi') return undefined;
  const { resolveAwbClaudeResumeId, resolveAwbCodexResumeId } = await import(
    '../awb/chatTransport.js'
  );
  const resolve = agentKind === 'codex' ? resolveAwbCodexResumeId : resolveAwbClaudeResumeId;
  return resolve(sessionId, workingDir, localSdkSessionId);
}

async function goalLiveModelIsStale(
  sessionId: string,
  live: SessionLike,
  deps: RestoreGoalSessionDeps,
): Promise<boolean> {
  if (!isAwbBackedSession(live.workDir, live.remoteHostId)) return false;
  const desiredModel = await (deps.readSessionModel ?? readSessionModelFromDb)(sessionId).catch(() => null);
  return liveSessionNeedsModelRebuild({
    liveModel: live.model,
    desiredModel,
    catalogIds: (deps.catalogIds ?? getAwbModelIdsSnapshot)(live.agentKind),
  });
}

/** 目录里已经没有这个模型时按目录回落（与 SEND 建会话时的 reconcileAwbSessionModel 同一口径）。 */
function catalogModelFor(
  agentKind: AgentKind,
  workingDir: string,
  model: string,
  deps: RestoreGoalSessionDeps,
): string {
  return (
    reconcileSessionModel({
      model,
      catalogIds: (deps.catalogIds ?? getAwbModelIdsSnapshot)(agentKind),
      awbBacked: isAwbBackedSession(workingDir, null),
    }) ?? model
  );
}

/**
 * Resume a dormant Goal session with the same persisted Orca context as SEND.
 * AWB uses the live maker Session (remoteCcQueryFactory → cc-mgr), same as chat.
 */
export async function restoreSessionForGoal(
  sessionId: string,
  deps: RestoreGoalSessionDeps,
  requireNativeResume = false,
): Promise<SessionLike | undefined> {
  const live = deps.maker.getSession(sessionId);
  // A failed close leaves the Session in Maker's live map with status=error.
  // Do not hand that poisoned object back to Goal: Maker.createSession owns the
  // retry-close-then-rebuild boundary for this exact state.
  if (live?.isRuntimeRetired?.()) {
    requireNativeResume = true;
    await withRehydrateCloseSuppressed(sessionId, () => deps.maker.closeSession(sessionId));
  } else if (live && live.getStatus?.() !== 'error') {
    if (!(await goalLiveModelIsStale(sessionId, live, deps))) return live;
    // 与普通发送同一条对账（awb/sessionModelStale.ts）：用户在目标运行中切了模型、或模型已下架，
    // 活会话还拿着旧模型。关掉它，落到下面按表里模型重建（resume 从 Server 恢复历史）。
    deps.warn('[goal-host] live session model drifted; rebuilding before goal turn', {
      sessionId,
      liveModel: live.model ?? null,
    });
    await withRehydrateCloseSuppressed(sessionId, () => deps.maker.closeSession(sessionId));
  }

  const meta = await deps.maker.getSessionMeta(sessionId).catch(() => null);
  if (!meta) {
    // DB may still have the row when maker meta is empty (AWB product sessions).
    const row = await (deps.getSessionRow ?? getSessionRowSnapshot)(sessionId).catch(() => null);
    const remoteHostId = row?.remoteHostId ?? null;
    const providerId = row?.providerId ?? null;
    // `ssh://host/dir` 项目也跑在 Server 上, resume 标识同样存在 Server 侧 ——
    // 漏掉它, 目标模式恢复出来的是空会话, 之前聊的全丢。
    if (isAwbBackedSession(row?.workingDir, remoteHostId) || isAwbProviderId(providerId)) {
      try {
        const workingDir = row?.workingDir ?? 'awb://default';
        // meta 缺失时引擎只能从会话行取;行里没有(防御)才落 claude-code —— 硬编码
        // 会把 Codex 目标错存成 claude-code,后续 getAccountLimit 之类按 agentKind
        // 读账号配额的逻辑全部读错(同类问题 controller.ts ensureSession 已踩过)。
        const agentKind = dbToMakerAgentKind(row?.agentKind);
        const opts: MakerSessionCreateOpts = {
          id: sessionId,
          agentKind,
          workingDir,
          // ssh:// 项目的工作区解析靠 (workingDir, remoteHostId) 这一对, 不能压成 'awb'。
          remoteHostId: remoteHostId ?? 'awb',
          providerId: providerId ?? 'awb-server',
          // meta 缺失时模型只能从会话行取;行里没有就按引擎用 Server 的建库默认。
          model: catalogModelFor(agentKind, workingDir, row?.model?.trim() || defaultModelFor(agentKind), deps),
          ...(requireNativeResume && agentKind === 'codex' ? { requireNativeResume: true } : {}),
          resumeSessionId: await resolveAwbResumeIdForEngine(
            agentKind,
            sessionId,
            workingDir,
            null,
          ),
        };
        const session = await deps.maker.createSession(opts);
        (deps.wireSession ?? wireSessionToIpc)(session);
        return session;
      } catch (err) {
        deps.warn('[goal-host] ensureSession AWB createSession failed', {
          sessionId,
          error: String(err),
        });
        return undefined;
      }
    }
    deps.warn('[goal-host] cannot resume session (no meta)', { sessionId });
    return undefined;
  }

  try {
    const row = await (deps.getSessionRow ?? getSessionRowSnapshot)(sessionId);
    let resumeSessionId = claudeResumeSessionId(meta.sdkSessionId);
    const awbBacked = isAwbBackedSession(meta.workDir, meta.remoteHostId);
    if (!resumeSessionId && awbBacked) {
      resumeSessionId = await resolveAwbResumeIdForEngine(
        meta.agentKind,
        sessionId,
        meta.workDir,
        meta.sdkSessionId ?? null,
      );
    }
    const opts: MakerSessionCreateOpts = {
      id: sessionId,
      agentKind: meta.agentKind,
      workingDir: meta.workDir,
      model: awbBacked && meta.model ? catalogModelFor(meta.agentKind, meta.workDir, meta.model, deps) : meta.model,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      fastMode: meta.fastMode,
      resumeSessionId,
      ...(requireNativeResume && meta.agentKind === 'codex' ? { requireNativeResume: true } : {}),
      remoteHostId: meta.remoteHostId,
      // A persisted null explicitly selects the Kwork default route for Pi;
      // only a missing row has no route value to pass through. Do not use
      // `row?.providerId ?? x` — that collapses intentional null into x.
      providerId: row
        ? (row.providerId ?? (awbBacked ? 'awb-server' : row.providerId))
        : awbBacked
          ? 'awb-server'
          : undefined,
    };

    await (deps.prepareOrcaStart ?? preparePersistedOrcaSessionStart)(sessionId, opts);
    (deps.hydrateProvider ?? hydrateSessionProvider)(sessionId, row?.providerId ?? null);

    const session = await deps.maker.createSession(opts);
    (deps.markOrcaHydrated ?? markOrcaMcpHydratedIfNeeded)(session.id, opts);
    (deps.wireSession ?? wireSessionToIpc)(session);
    return session;
  } catch (err) {
    deps.warn('[goal-host] ensureSession createSession failed', {
      sessionId,
      error: String(err),
    });
    return undefined;
  }
}
