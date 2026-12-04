import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: () => ({ rpc }),
}));

import { checkAwbScheduleModel, resolveAwbScheduleStartModel } from '../scheduleModelCheck.js';
import { recordAwbModelCatalog, resetAwbModelCatalogSnapshot } from '../modelCatalogSnapshot.js';

describe('checkAwbScheduleModel', () => {
  beforeEach(() => {
    rpc.mockReset();
    resetAwbModelCatalogSnapshot();
  });

  it('按引擎读 Server 目录：在目录里放行，不在就列出可选模型', async () => {
    rpc.mockResolvedValue({ availableModels: [{ id: 'gpt-5.6-terra' }] });
    expect(await checkAwbScheduleModel('codex', 'gpt-5.6-terra')).toBeNull();
    const problem = await checkAwbScheduleModel('codex', 'claude-opus-5');
    expect(problem).toContain('gpt-5.6-terra');
    expect(rpc).toHaveBeenCalledWith('agent_capabilities', { agent: 'codex' });
  });

  it('读目录失败时用上次快照；什么都不知道就放行', async () => {
    rpc.mockRejectedValue(new Error('offline'));
    expect(await checkAwbScheduleModel('claude-code', 'anything')).toBeNull();
    recordAwbModelCatalog({ models: [{ id: 'glm-5.3-flash' }] }, 'claude-code');
    expect(await checkAwbScheduleModel('claude-code', 'glm-5.3-flash[1m]')).toBeNull();
    expect(await checkAwbScheduleModel('claude-code', 'gpt-5')).toContain('glm-5.3-flash');
  });

  it('pi 引擎不走 Server 目录，不校验', async () => {
    expect(await checkAwbScheduleModel('pi', 'x')).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('resolveAwbScheduleStartModel', () => {
  beforeEach(() => {
    rpc.mockReset();
    resetAwbModelCatalogSnapshot();
  });

  it.each(['claude-code', 'codex'] as const)('%s:按引擎读 Server 目录，取起点模型', async (agent) => {
    rpc.mockResolvedValue({ availableModels: [{ id: `${agent}-first` }, { id: 'other' }] });
    expect(await resolveAwbScheduleStartModel(agent)).toBe(`${agent}-first`);
    expect(rpc).toHaveBeenCalledWith('agent_capabilities', { agent });
  });

  it('Server 指定了起点模型就用它', async () => {
    rpc.mockResolvedValue({ availableModels: [{ id: 'a' }, { id: 'b' }], defaultModel: 'b' });
    expect(await resolveAwbScheduleStartModel('codex')).toBe('b');
  });

  it('目录读不到或为空时报错，不给写死的模型', async () => {
    rpc.mockRejectedValue(new Error('offline'));
    await expect(resolveAwbScheduleStartModel('claude-code')).rejects.toThrow('offline');
    rpc.mockResolvedValue({ availableModels: [] });
    await expect(resolveAwbScheduleStartModel('codex')).rejects.toThrow('模型目录');
  });

  it('pi 不在 Server 上跑，直接报错', async () => {
    await expect(resolveAwbScheduleStartModel('pi')).rejects.toThrow('pi');
    expect(rpc).not.toHaveBeenCalled();
  });
});
