import { describe, expect, it, vi } from 'vitest';
import { refreshCodexMcpEnvironment } from '../codexMcpRefresh.js';
import { DeferredCodexRestartService } from '../deferredCodexRestart.js';

describe('custom MCP refresh while Codex is busy', () => {
  it('keeps the live cache while busy and clears it after the idle restart', async () => {
    let busy = true;
    const order: string[] = [];
    const restart = async () => { if (busy) throw new Error('busy'); order.push('restart'); };
    const shutdown = async () => { order.push('shutdown'); };
    const deferred = new DeferredCodexRestartService({
      restart: async () => { await restart(); await shutdown(); },
      hasBusyLocalCodexSession: () => busy,
      listLocalCodexSessionIds: () => ['session'],
      onApplied: () => { order.push('applied'); },
    });
    try {
      const result = await refreshCodexMcpEnvironment({ restartCodex: restart,
        shutdownCodexEnvironment: shutdown, onDeferred: () => deferred.schedule('custom MCP') });
      expect(result.codexMcpRefreshed).toBe(false);
      expect(deferred.isPending()).toBe(true);
      expect(order).toEqual([]);
      busy = false;
      await deferred.flushBeforeLocalCodexSessionStart();
      expect(order).toEqual(['restart', 'shutdown', 'applied']);
      expect(deferred.isPending()).toBe(false);
    } finally { deferred.clear(); }
  });
});
