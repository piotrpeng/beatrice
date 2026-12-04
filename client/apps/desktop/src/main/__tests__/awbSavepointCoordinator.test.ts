/**
 * AWB savepoint coordinator: turn-boundary snapshot bookkeeping for Codex
 * sessions whose workspace lives on the Kwork node.
 *
 * The node RPCs are stubbed so these stay pure and fast; the git behaviour they
 * drive is covered by server/tests/test_savepoints.py against a real repo.
 *
 * Invariants:
 *   - only AWB Codex sessions produce savepoint traffic
 *   - a turn writes turn-start then after-edit, with after-edit baselined on
 *     turn-start and anchored to the user message
 *   - an unchanged worktree produces no after-edit (skip)
 *   - a failed turn-start/after-edit leaves a `rewind-blocked` gap marker
 *   - an aborted turn leaves nothing behind
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const capture = vi.fn();
const marker = vi.fn();

vi.mock('../awb/savepoints.js', () => ({
  awbSavepointCapture: (...args: unknown[]) => capture(...args),
  awbSavepointMarker: (...args: unknown[]) => marker(...args),
  isAwbSavepointBlockedStateError: (err: unknown) =>
    (err as { code?: string } | null)?.code === 'blocked_git_state',
}));

// isAwbBackedSession is what gates the whole coordinator; use the real one so
// the awb:// / ssh:// / device-link distinctions are exercised for real.
const { AwbSavepointCoordinator } = await import('../git-snapshot/awbSavepointCoordinator');

const AWB_CTX = {
  agentKind: 'codex',
  workDir: 'awb://default',
  remoteHostId: 'awb',
};

describe('AwbSavepointCoordinator', () => {
  beforeEach(() => {
    capture.mockReset();
    marker.mockReset();
  });

  it('captures turn-start then a baselined after-edit', async () => {
    capture
      .mockResolvedValueOnce({ commit: 'start1', tree: 't1', skipped: false })
      .mockResolvedValueOnce({ commit: 'after1', tree: 't2', skipped: false });

    const c = new AwbSavepointCoordinator();
    await c.onTurnStart('sess_1', AWB_CTX, 'm1');
    await c.onTurnEnd('sess_1', AWB_CTX);

    expect(capture).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = capture.mock.calls;
    expect(firstCall[0]).toBe('awb://default');
    expect(firstCall[1]).toMatchObject({ sessionId: 'sess_1', kind: 'turn-start', anchor: 'm1' });
    expect(secondCall[1]).toMatchObject({
      sessionId: 'sess_1',
      kind: 'after-edit',
      anchor: 'm1',
      baselineCommit: 'start1',
      skipIfTreeEquals: 'start1',
    });
    expect(marker).not.toHaveBeenCalled();
  });

  it('skips the after-edit when the worktree is unchanged', async () => {
    capture
      .mockResolvedValueOnce({ commit: 'start1', tree: 't1', skipped: false })
      .mockResolvedValueOnce({ commit: null, tree: 't1', skipped: true });

    const c = new AwbSavepointCoordinator();
    await c.onTurnStart('sess_1', AWB_CTX, 'm1');
    await c.onTurnEnd('sess_1', AWB_CTX);

    expect(capture).toHaveBeenCalledTimes(2);
    expect(marker).not.toHaveBeenCalled();
  });

  it('writes a gap marker when the after-edit capture fails', async () => {
    capture
      .mockResolvedValueOnce({ commit: 'start1', tree: 't1', skipped: false })
      .mockRejectedValueOnce(new Error('node exploded'));
    marker.mockResolvedValue('gap1');

    const c = new AwbSavepointCoordinator();
    await c.onTurnStart('sess_1', AWB_CTX, 'm1');
    await c.onTurnEnd('sess_1', AWB_CTX);

    expect(marker).toHaveBeenCalledTimes(1);
    expect(marker.mock.calls[0][1]).toMatchObject({
      sessionId: 'sess_1',
      kind: 'rewind-blocked',
      anchor: 'm1',
    });
  });

  it('writes a gap marker when the turn-start baseline is missing', async () => {
    // A turn-start that produced no commit means this turn has no baseline, so a
    // rewind across it must be refused rather than silently keeping its changes.
    capture.mockResolvedValueOnce({ commit: null, tree: '', skipped: false });
    marker.mockResolvedValue('gap1');

    const c = new AwbSavepointCoordinator();
    await c.onTurnStart('sess_1', AWB_CTX, 'm1');
    await c.onTurnEnd('sess_1', AWB_CTX);

    expect(marker).toHaveBeenCalledTimes(1);
    expect(marker.mock.calls[0][1]).toMatchObject({ kind: 'rewind-blocked' });
  });

  it('leaves nothing behind when the turn aborts', async () => {
    capture.mockResolvedValueOnce({ commit: 'start1', tree: 't1', skipped: false });

    const c = new AwbSavepointCoordinator();
    await c.onTurnStart('sess_1', AWB_CTX, 'm1');
    c.onTurnAbort('sess_1');
    await c.onTurnEnd('sess_1', AWB_CTX);

    // The aborted turn's record was dropped, so no after-edit and no marker.
    expect(capture).toHaveBeenCalledTimes(1);
    expect(marker).not.toHaveBeenCalled();
  });

  it('does nothing for a Claude AWB session (native checkpoint instead)', async () => {
    const c = new AwbSavepointCoordinator();
    await c.onTurnStart('sess_1', { ...AWB_CTX, agentKind: 'claude-code' }, 'm1');
    await c.onTurnEnd('sess_1', { ...AWB_CTX, agentKind: 'claude-code' });
    expect(capture).not.toHaveBeenCalled();
  });

  it('does nothing for an SSH project (same gate as Claude rewind)', async () => {
    const c = new AwbSavepointCoordinator();
    const sshCtx = { agentKind: 'codex', workDir: 'ssh://web-1/srv/app', remoteHostId: 'web-1' };
    await c.onTurnStart('sess_1', sshCtx, 'm1');
    await c.onTurnEnd('sess_1', sshCtx);
    expect(capture).not.toHaveBeenCalled();
  });

  it('does nothing for a local (non-AWB) codex session', async () => {
    const c = new AwbSavepointCoordinator();
    const localCtx = { agentKind: 'codex', workDir: 'C:/work/app', remoteHostId: null };
    await c.onTurnStart('sess_1', localCtx, 'm1');
    await c.onTurnEnd('sess_1', localCtx);
    expect(capture).not.toHaveBeenCalled();
  });
});
