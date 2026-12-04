import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: () => ({ rpc }) }));

import { ensureAwbModelCatalogSnapshot } from '../serverAgentModels.js';
import {
  getAwbModelContextWindow,
  recordAwbModelCatalog,
  resetAwbModelCatalogSnapshot,
} from '../modelCatalogSnapshot.js';

describe('ensureAwbModelCatalogSnapshot', () => {
  beforeEach(() => {
    rpc.mockReset();
    resetAwbModelCatalogSnapshot();
  });

  it('快照冷时读一次目录并写入快照', async () => {
    rpc.mockResolvedValue({ availableModels: [{ id: 'gpt-x', contextWindow: 400_000 }] });
    await ensureAwbModelCatalogSnapshot('codex');
    expect(rpc).toHaveBeenCalledWith('agent_capabilities', { agent: 'codex' });
    expect(getAwbModelContextWindow('codex', 'gpt-x')).toBe(400_000);
  });

  it('快照已有就不再请求', async () => {
    recordAwbModelCatalog({ models: [{ id: 'a' }] }, 'claude-code');
    await ensureAwbModelCatalogSnapshot('claude-code');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('读目录失败不抛错、快照保持冷', async () => {
    rpc.mockRejectedValue(new Error('offline'));
    await expect(ensureAwbModelCatalogSnapshot('codex')).resolves.toBeUndefined();
    expect(getAwbModelContextWindow('codex', 'gpt-x')).toBeNull();
  });
});
