import { describe, expect, it, vi } from 'vitest';
const refresh = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../custom-mcp-registry.js', () => ({ refreshCustomMcpProviders: refresh }));
import { applyCustomMcpChanges, setCustomMcpChangeEffects } from '../custom-mcp-changes.js';

describe('custom MCP change boundary', () => {
  it('refreshes the provider snapshot before broadcasting and reporting deferred Codex status', async () => {
    const order: string[] = [];
    refresh.mockImplementation(async () => { order.push('refresh'); });
    setCustomMcpChangeEffects({
      broadcastChanged: () => { order.push('broadcast'); },
      invalidateCodex: async () => { order.push('invalidate'); return { codexMcpRefreshed: false }; },
    });
    expect(await applyCustomMcpChanges()).toEqual({ codexMcpRefreshed: false });
    expect(order).toEqual(['refresh', 'broadcast', 'invalidate']);
  });
});
