// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { createCustomMcpServer, updateCustomMcpServer, deleteCustomMcpServer } from '../lib/customMcpServers';

const config = { id: 'custom_probe', name: 'Probe', transport: 'http' as const, url: 'https://example.test/mcp' };
const maker = {
  createCustomMcpServer: vi.fn(), updateCustomMcpServer: vi.fn(),
  deleteCustomMcpServer: vi.fn(), refreshCustomMcpCodex: vi.fn(),
};
const store = vi.fn();
const remove = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  maker.createCustomMcpServer.mockResolvedValue({ ok: true, codexMcpRefreshed: true });
  maker.updateCustomMcpServer.mockResolvedValue({ ok: true, codexMcpRefreshed: true });
  maker.deleteCustomMcpServer.mockResolvedValue({ ok: true, codexMcpRefreshed: false });
  maker.refreshCustomMcpCodex.mockResolvedValue({ ok: true, codexMcpRefreshed: false });
  store.mockResolvedValue(true);
  remove.mockResolvedValue(true);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    maker, safeStorageStore: store, safeStorageRemove: remove,
  } });
});
it('reports the refresh after the token is saved, rather than the earlier configuration refresh', async () => {
  store.mockImplementation(async () => { expect(maker.refreshCustomMcpCodex).not.toHaveBeenCalled(); return true; });
  expect((await createCustomMcpServer(config, 'test-token')).codexMcpRefreshed).toBe(false);
  expect(store).toHaveBeenCalledOnce();
  expect(maker.refreshCustomMcpCodex).toHaveBeenCalledOnce();
});
it('refreshes after explicitly clearing a token and returns deferred status', async () => {
  expect((await updateCustomMcpServer(config, '', true)).codexMcpRefreshed).toBe(false);
  expect(remove).toHaveBeenCalledOnce();
  expect(maker.refreshCustomMcpCodex).toHaveBeenCalledOnce();
});
it('retains the save result when credentials were not changed', async () => {
  expect((await updateCustomMcpServer(config, '', false)).codexMcpRefreshed).toBe(true);
  expect(maker.refreshCustomMcpCodex).not.toHaveBeenCalled();
});
it('returns deferred status on deletion', async () => {
  expect((await deleteCustomMcpServer(config.id)).codexMcpRefreshed).toBe(false);
});
it('does not claim a refresh was queued when its IPC failed', async () => {
  maker.refreshCustomMcpCodex.mockRejectedValue(new Error('disconnected'));
  await expect(createCustomMcpServer(config, '')).rejects.toThrow('disconnected');
});
