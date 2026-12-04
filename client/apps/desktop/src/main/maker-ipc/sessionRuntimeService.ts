import type {
  ControlResult,
  SessionRuntimeConfigurationErrorCode,
  SessionRuntimeConfigurationPatch,
  SessionRuntimeConfigurationResult,
} from '@cindy/mcps';

import { isAwbBackedSession } from '../../shared/awbProfile.js';
import { AWB_PROVIDER_ID } from '../../shared/awbRemoteCatalog.js';
import type { ScheduledModelSelection } from './scheduledModelSelection.js';

export type SessionRuntimeProfile = ScheduledModelSelection;
export interface SessionRuntimeTarget {
  profile: SessionRuntimeProfile;
  workingDir: string | null;
  remoteHostId: string | null;
  source: string | null;
  pendingRevision: number;
  pendingProfile: SessionRuntimeProfile | null;
}
export type SessionRuntimePatch = SessionRuntimeConfigurationPatch;
export type SessionRuntimeErrorCode = SessionRuntimeConfigurationErrorCode;
export type SessionRuntimeConfiguration = SessionRuntimeConfigurationResult;
export interface SessionRuntimeServiceDeps {
  ownerEpoch(): unknown;
  /** Synchronous pending-switch revision, including set/clear ABA transitions. */
  pendingRevision(sessionId: string): number;
  /** Production injects withSendToSessionLock; adapters must not reacquire it. */
  withSessionLock<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  read(sessionId: string): Promise<SessionRuntimeTarget | null>;
  isBusy(sessionId: string): boolean;
  /** Reuse resolveScheduledModelSelectionLive and the existing native route guard. */
  resolve(profile: SessionRuntimeProfile, context: { awbBacked: boolean; targetSessionId: string }): Promise<SessionRuntimeProfile>;
  /** Write the complete profile atomically; call assertCurrent immediately before side effects. */
  persist(sessionId: string, profile: SessionRuntimeProfile, assertCurrent: () => void): Promise<void>;
  applyLocal(sessionId: string, profile: SessionRuntimeProfile, assertCurrent: () => void): Promise<void | { status: 'applied' | 'deferred' }>;
  retireLocal(sessionId: string, assertCurrent: () => void): Promise<void>;
  /** Reuse performSessionAgentSwitch, including its pending registry and broadcasts. */
  stageHarness(sessionId: string, profile: SessionRuntimeProfile, assertCurrent: () => void): Promise<{ deferred?: boolean }>;
}

class RuntimeConflict extends Error {}
const failure = (errorCode: SessionRuntimeErrorCode, message: string) => ({ ok: false as const, errorCode, message });
const fingerprint = (target: SessionRuntimeTarget) => JSON.stringify([
  target.profile, target.workingDir, target.remoteHostId, target.source,
  target.pendingRevision, target.pendingProfile,
]);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** One CAS service per host, sharing the ordinary send lock and owner fence. */
export function createSessionRuntimeService(deps: SessionRuntimeServiceDeps) {
  const states = new Map<string, { owner: unknown; generation: number; fingerprint: string; recoveryRequired: boolean }>();
  const observe = (id: string, owner: unknown, target: SessionRuntimeTarget) => {
    const value = fingerprint(target);
    let state = states.get(id);
    if (!state) {
      state = { owner, generation: 0, fingerprint: value, recoveryRequired: false };
      states.set(id, state);
    } else if (state.owner !== owner) {
      state.owner = owner;
      state.generation += 1;
      state.fingerprint = value;
      state.recoveryRequired = false;
    } else if (state.fingerprint !== value) {
      state.generation += 1;
      state.fingerprint = value;
    }
    return state;
  };
  const snapshot = (state: ReturnType<typeof observe>, target: SessionRuntimeTarget): SessionRuntimeConfiguration => ({
    runtimeGeneration: state.generation,
    configuration: { ...target.profile },
    pendingMutation: target.pendingProfile ? { profile: { ...target.pendingProfile } } : null,
    recoveryRequired: state.recoveryRequired,
  });
  const assertOwner = (owner: unknown) => {
    if (owner !== deps.ownerEpoch()) throw new RuntimeConflict('会话所属账号已变化，请重新查询运行配置。');
  };

  return {
    async getSessionRuntimeConfiguration({ targetSessionId }: { targetSessionId: string }): Promise<ControlResult<SessionRuntimeConfiguration, SessionRuntimeErrorCode>> {
      if (typeof targetSessionId !== 'string' || !targetSessionId.trim()) return failure('INVALID_ARGS', 'session_id 必填。');
      const owner = deps.ownerEpoch();
      return deps.withSessionLock(targetSessionId, async () => {
        try {
          assertOwner(owner);
          const target = await deps.read(targetSessionId);
          assertOwner(owner);
          if (!target) return failure('NOT_FOUND', '目标会话不存在。');
          if (deps.pendingRevision(targetSessionId) !== target.pendingRevision) {
            return failure('CONFLICT', '会话切换意图已变化，请重新查询运行配置。');
          }
          return { ok: true, ...snapshot(observe(targetSessionId, owner, target), target) };
        } catch (error) {
          return failure(error instanceof RuntimeConflict ? 'CONFLICT' : 'APPLY_FAILED', messageOf(error));
        }
      });
    },
    async setSessionRuntime(params: { targetSessionId: string; expectedGeneration: number; patch: SessionRuntimePatch }): Promise<ControlResult<SessionRuntimeConfiguration & {
      generation: number; status: 'applied' | 'deferred'; effectiveBoundary: 'next_send' | 'immediate';
    }, SessionRuntimeErrorCode>> {
      const { targetSessionId, expectedGeneration, patch } = params;
      if (typeof targetSessionId !== 'string' || !targetSessionId.trim() ||
          !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0 ||
          !patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
          Object.keys(patch).some((key) => !['harness', 'model', 'providerId', 'effort', 'fastMode'].includes(key)) ||
          ('harness' in patch && !['claude-code', 'codex', 'pi'].includes(patch.harness!)) ||
          ('model' in patch && (typeof patch.model !== 'string' || !patch.model.trim())) ||
          ('providerId' in patch && patch.providerId !== null && (typeof patch.providerId !== 'string' || !patch.providerId.trim())) ||
          ('effort' in patch && patch.effort !== null && !['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(patch.effort!)) ||
          ('fastMode' in patch && typeof patch.fastMode !== 'boolean') ||
          ('harness' in patch && !patch.model)) {
        return failure('INVALID_ARGS', '必须提供 expected_generation 和非空配置 patch；harness 必须连同 model 提供。');
      }
      const owner = deps.ownerEpoch();
      return deps.withSessionLock(targetSessionId, async () => {
        let expectedPendingRevision: number | undefined;
        let mutationState: ReturnType<typeof observe> | undefined;
        const assertCurrent = () => {
          assertOwner(owner);
          if (expectedPendingRevision !== undefined && deps.pendingRevision(targetSessionId) !== expectedPendingRevision) {
            throw new RuntimeConflict('会话切换意图已变化，请重新查询运行配置。');
          }
        };
        try {
          assertCurrent();
          const original = await deps.read(targetSessionId);
          assertCurrent();
          if (!original) return failure('NOT_FOUND', '目标会话不存在。');
          expectedPendingRevision = original.pendingRevision;
          assertCurrent();
          const state = observe(targetSessionId, owner, original);
          if (state.generation !== expectedGeneration) return failure('CONFLICT', '运行配置已变化，请重新 get_session_runtime 后再提交。');
          if (state.recoveryRequired) return failure('RECOVERY_REQUIRED', '上一次运行配置修改未能恢复，请先关闭并重新打开会话。');
          if (original.source === 'review') return failure('ROUTE_UNAVAILABLE', '审查任务沿用源任务配置。');
          const awbBacked = isAwbBackedSession(original.workingDir, original.remoteHostId);
          const switching = patch.harness !== undefined && patch.harness !== original.profile.agentKind;
          if (switching && original.remoteHostId && !awbBacked) return failure('ROUTE_UNAVAILABLE', '原生 SSH 远端会话不支持切换 Harness。');
          if (switching && deps.isBusy(targetSessionId)) return failure('SESSION_BUSY', '目标会话正在运行，请在当前 turn 完成后切换 Harness。');
          if (awbBacked && patch.providerId != null && patch.providerId !== AWB_PROVIDER_ID) return failure('ROUTE_UNAVAILABLE', 'AWB / SSH 项目必须使用 Server 模型目录。');
          const { harness, ...changes } = patch;
          const profile: SessionRuntimeProfile = {
            ...original.profile, ...changes,
            agentKind: harness ?? original.profile.agentKind,
            ...(awbBacked ? { providerId: AWB_PROVIDER_ID } : {}),
          };
          let resolved: SessionRuntimeProfile;
          try {
            resolved = await deps.resolve(profile, { awbBacked, targetSessionId });
          } catch (error) {
            assertCurrent();
            return failure('ROUTE_UNAVAILABLE', messageOf(error));
          }
          assertCurrent();
          const latest = await deps.read(targetSessionId);
          assertCurrent();
          if (!latest) return failure('NOT_FOUND', '目标会话不存在。');
          if (observe(targetSessionId, owner, latest).generation !== expectedGeneration) return failure('CONFLICT', '运行配置或切换意图已变化，请重新查询。');
          if (switching && deps.isBusy(targetSessionId)) return failure('SESSION_BUSY', '目标会话正在运行，请在当前 turn 完成后切换 Harness。');
          if (!switching && !awbBacked && resolved.providerId !== original.profile.providerId && deps.isBusy(targetSessionId)) {
            return failure('SESSION_BUSY', '目标会话正在运行，请在当前 turn 完成后切换 Provider。');
          }
          // Even a failed partial mutation consumes the generation: old writers cannot retry blindly.
          state.generation += 1;
          mutationState = state;
          let status: 'applied' | 'deferred' = 'applied';
          if (switching) {
            try {
              const result = await deps.stageHarness(targetSessionId, resolved, assertCurrent);
              assertOwner(owner);
              // The handoff commits its own pending revision; its adapter owns that CAS.
              expectedPendingRevision = undefined;
              status = result.deferred ? 'deferred' : 'applied';
            } catch (error) {
              assertOwner(owner);
              if (error instanceof RuntimeConflict) throw error;
              expectedPendingRevision = undefined;
              // The existing handoff owns compensation. Fence if it changed anything before failing.
              const after = await deps.read(targetSessionId);
              assertCurrent();
              state.recoveryRequired = !after || fingerprint(after) !== fingerprint(original);
              if (after) state.fingerprint = fingerprint(after);
              return failure(state.recoveryRequired ? 'RECOVERY_REQUIRED' : 'APPLY_FAILED', messageOf(error));
            }
          } else {
            try {
              await deps.persist(targetSessionId, resolved, assertCurrent);
              assertCurrent();
              if (!awbBacked) {
                const result = await deps.applyLocal(targetSessionId, resolved, assertCurrent);
                assertCurrent();
                if (result?.status === 'deferred') status = 'deferred';
              }
            } catch (error) {
              assertCurrent();
              try {
                if (!awbBacked) {
                  await deps.retireLocal(targetSessionId, assertCurrent);
                  assertCurrent();
                }
                await deps.persist(targetSessionId, original.profile, assertCurrent);
                assertCurrent();
              } catch (recoveryError) {
                assertCurrent();
                state.recoveryRequired = true;
                const failed = await deps.read(targetSessionId);
                assertCurrent();
                if (failed) state.fingerprint = fingerprint(failed);
                return failure('RECOVERY_REQUIRED', `${messageOf(error)}；恢复失败：${messageOf(recoveryError)}`);
              }
              const restored = await deps.read(targetSessionId);
              assertCurrent();
              if (!restored || JSON.stringify(restored.profile) !== JSON.stringify(original.profile)) {
                state.recoveryRequired = true;
                return failure('RECOVERY_REQUIRED', '无法确认会话配置已完整恢复。');
              }
              state.fingerprint = fingerprint(restored);
              return failure('APPLY_FAILED', messageOf(error));
            }
          }
          const committed = await deps.read(targetSessionId);
          assertCurrent();
          if (!committed) {
            state.recoveryRequired = true;
            return failure('RECOVERY_REQUIRED', '配置修改后无法确认目标会话，请关闭并重新打开会话。');
          }
          if (deps.pendingRevision(targetSessionId) !== committed.pendingRevision) {
            throw new RuntimeConflict('会话切换意图已变化，请重新查询运行配置。');
          }
          state.fingerprint = fingerprint(committed);
          if (committed.pendingProfile) status = 'deferred';
          return { ok: true, ...snapshot(state, committed), generation: state.generation, status,
            effectiveBoundary: awbBacked || switching || status === 'deferred' ? 'next_send' : 'immediate' };
        } catch (error) {
          if (mutationState && owner === deps.ownerEpoch()) mutationState.recoveryRequired = true;
          return failure(error instanceof RuntimeConflict ? 'CONFLICT' : mutationState ? 'RECOVERY_REQUIRED' : 'APPLY_FAILED', messageOf(error));
        }
      });
    },
  };
}
