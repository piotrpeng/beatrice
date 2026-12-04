/**
 * AWB savepoint coordinator — file-rewind anchors for AWB Codex sessions.
 *
 * The local GitSnapshotCoordinator runs git against the user's own disk and
 * deliberately returns null for remote sessions (`getSessionContext` bails on
 * `meta.remoteHostId`). An AWB session's workspace lives on the node instead, so
 * this coordinator provides the same turn-boundary semantics through the node's
 * savepoint RPCs:
 *
 *   turn start → `turn-start` snapshot (the baseline for this turn)
 *   turn end   → `after-edit` snapshot, anchored to the user message, with
 *                `baselineCommit` pointing at the turn-start snapshot
 *   turn abort → drop the record (an aborted turn has no after-edit, so a
 *                rewind across it finds no savepoint and degrades safely)
 *
 * Failures are swallowed after logging: snapshot bookkeeping must never block or
 * fail an agent turn. A workspace that is not a git repo yields no chain, and the
 * planner falls back to conversation-only rewind.
 *
 * Only Codex needs this. Claude's AWB file rewind rides the SDK's native
 * checkpoint through cc-mgr; Codex has no file checkpoint at all.
 */

import { randomUUID } from 'node:crypto';

import { isAwbBackedSession, parseSshProjectWorkingDir } from '../../shared/awbProfile.js';
import { createLogger } from '../logger.js';
import {
  awbSavepointCapture,
  awbSavepointMarker,
  isAwbSavepointBlockedStateError,
} from '../awb/savepoints.js';

const log = createLogger('awb-savepoint-coordinator');

interface PendingTurn {
  anchorClientId: string;
  /** Turn-start snapshot commit; undefined when that capture failed. */
  turnStartCommit?: string;
  /** True when the turn-start capture could not produce a baseline. */
  baselineMissing: boolean;
}

export interface AwbSavepointSessionContext {
  agentKind: string;
  workDir: string;
  remoteHostId: string | null;
}

export class AwbSavepointCoordinator {
  /** FIFO of pending turn-start records per session (turns can overlap). */
  private readonly pending = new Map<string, PendingTurn[]>();

  /**
   * Turn-start hook. Captures the pre-turn worktree state as this turn's
   * baseline. Fire-and-forget safe: all errors are swallowed.
   */
  async onTurnStart(sessionId: string, ctx: AwbSavepointSessionContext, anchorClientId: string): Promise<void> {
    if (!this.applies(ctx)) return;
    const record: PendingTurn = { anchorClientId, baselineMissing: false };
    this.pushPending(sessionId, record);
    try {
      const result = await awbSavepointCapture(ctx.workDir, {
        sessionId,
        kind: 'turn-start',
        label: 'Turn start',
        anchor: anchorClientId,
      });
      record.turnStartCommit = result.commit ?? undefined;
      record.baselineMissing = !result.commit;
    } catch (err) {
      record.baselineMissing = true;
      this.logCaptureFailure('turn-start', sessionId, err);
    }
  }

  /**
   * Turn-end hook. Writes the after-edit snapshot that a rewind reverts to.
   *
   * A failed after-edit leaves this turn's file delta unrecorded, so a
   * `rewind-blocked` marker is appended instead: without it a later rewind
   * across this turn would restore to a newer baseline and silently keep the
   * failed turn's changes while dropping its conversation.
   */
  async onTurnEnd(sessionId: string, ctx: AwbSavepointSessionContext): Promise<void> {
    const record = this.shiftPending(sessionId);
    if (!record || !this.applies(ctx)) return;

    if (record.baselineMissing || !record.turnStartCommit) {
      await this.writeGapMarker(sessionId, ctx, record.anchorClientId, 'File rewind gap: no turn-start baseline');
      return;
    }

    try {
      const result = await awbSavepointCapture(ctx.workDir, {
        sessionId,
        kind: 'after-edit',
        label: 'After edit',
        anchor: record.anchorClientId,
        baselineCommit: record.turnStartCommit,
        skipIfTreeEquals: record.turnStartCommit,
      });
      if (result.skipped) {
        log.debug('after-edit tree unchanged, snapshot skipped', { sessionId });
      }
    } catch (err) {
      this.logCaptureFailure('after-edit', sessionId, err);
      await this.writeGapMarker(sessionId, ctx, record.anchorClientId, 'File rewind gap: after-edit snapshot failed');
    }
  }

  /**
   * Turn-abort hook. The turn never produced an after-edit, so the record is
   * dropped rather than turned into a marker: a gap marker would block rewinds
   * across a turn that may not have changed anything.
   */
  onTurnAbort(sessionId: string): void {
    this.shiftPending(sessionId);
  }

  /** Drop per-session state (session closed). */
  onSessionClosed(sessionId: string): void {
    this.pending.delete(sessionId);
  }

  /** True when this coordinator owns file-rewind anchors for the session.
   *
   * SSH scratch projects are excluded deliberately, matching the Claude rewind
   * gate (`UserMessage.tsx`): their agent does run on the Server, but the git
   * workspace a rewind would restore is the scratch dir rather than anything the
   * user sees, so the product keeps the feature off for that project kind.
   */
  private applies(ctx: AwbSavepointSessionContext): boolean {
    if (ctx.agentKind !== 'codex') return false;
    if (parseSshProjectWorkingDir(ctx.workDir)) return false;
    return isAwbBackedSession(ctx.workDir, ctx.remoteHostId);
  }

  private async writeGapMarker(
    sessionId: string,
    ctx: AwbSavepointSessionContext,
    anchorClientId: string,
    label: string,
  ): Promise<void> {
    try {
      await awbSavepointMarker(ctx.workDir, {
        sessionId,
        kind: 'rewind-blocked',
        label,
        anchor: anchorClientId,
        extraMeta: { rollbackId: randomUUID() },
      });
    } catch (err) {
      this.logCaptureFailure('gap marker', sessionId, err);
    }
  }

  private logCaptureFailure(stage: string, sessionId: string, err: unknown): void {
    // A non-git workspace is the expected "no file rewind here" case, not a
    // fault worth a warning on every turn.
    if (isAwbSavepointBlockedStateError(err)) {
      log.info('savepoint skipped: repository has an in-progress git operation', { sessionId, stage });
      return;
    }
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'not_a_git_repo') {
      log.debug('savepoint skipped: workspace is not a git repository', { sessionId, stage });
      return;
    }
    log.warn(`[awb-savepoint] ${stage} failed (swallowed)`, {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  private pushPending(sessionId: string, record: PendingTurn): void {
    const queue = this.pending.get(sessionId) ?? [];
    queue.push(record);
    this.pending.set(sessionId, queue);
  }

  private shiftPending(sessionId: string): PendingTurn | undefined {
    const queue = this.pending.get(sessionId);
    if (!queue || queue.length === 0) return undefined;
    const record = queue.shift();
    if (queue.length === 0) this.pending.delete(sessionId);
    return record;
  }
}

let coordinator: AwbSavepointCoordinator | null = null;

/** Lazily-created singleton (mirrors the local coordinator's wiring). */
export function getAwbSavepointCoordinator(): AwbSavepointCoordinator {
  if (!coordinator) coordinator = new AwbSavepointCoordinator();
  return coordinator;
}

/** Test seam. */
export function resetAwbSavepointCoordinator(): void {
  coordinator = null;
}
