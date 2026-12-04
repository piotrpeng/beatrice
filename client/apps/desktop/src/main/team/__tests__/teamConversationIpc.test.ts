import { describe, expect, it, vi } from 'vitest';

const { handlers, replay, readMediaFile, trusted, readFile } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(), replay: vi.fn(), readMediaFile: vi.fn(), trusted: vi.fn(), readFile: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) },
  app: { getPath: () => '/tmp/kwork-test' }, BrowserWindow: {}, dialog: {}, Notification: class {}, shell: {} }));
vi.mock('../teamConversationRuntime.js', () => ({ teamConversationReplay: { replay, readMediaFile } }));
vi.mock('../teamConversationFiles.js', async (original) => ({
  ...await original<typeof import('../teamConversationFiles')>(), readTeamConversationFile: readFile,
}));
vi.mock('../../notificationService.js', () => ({ showTeamInboxToast: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: trusted }));
vi.mock('../teamEvents.js', () => ({ teamEventStream: { start: vi.fn() } }));
vi.mock('../employeeWorkspace.js', () => ({}));
vi.mock('../../secondary-windows.js', () => ({}));
vi.mock('../../awb/folderZip.js', () => ({}));
vi.mock('../../awb/importLocalFolder.js', () => ({}));
vi.mock('../../mcp-apps/sandboxProtocol.js', () => ({}));
vi.mock('../teamHttp.js', () => ({ TEAM_METHODS: [], TeamHttpError: Error }));

import { registerTeamIpc } from '../ipc';

registerTeamIpc();
const handle = handlers.get('team:replayConversation')!;

describe('Team replay IPC', () => {
  it('校验真实sender后才访问聊天回放', async () => {
    const sender = { sender: {} };
    const input = { chatId: 'chat', afterSeq: 1 };
    const result = { events: [], anchors: [], visibleRunIds: [], next_cursor: 1, high_watermark: 1, generation: 'generation', revision: 1 };
    replay.mockResolvedValueOnce(result);
    expect(await handle(sender, input)).toBe(result);
    expect(trusted).toHaveBeenCalledWith(sender);
    expect(replay).toHaveBeenCalledWith(input);
  });

  it('不允许未授权frame或附加SDK输入', async () => {
    const before = replay.mock.calls.length;
    trusted.mockImplementationOnce(() => { throw new Error('untrusted frame'); });
    await expect(handle({}, { chatId: 'chat' })).rejects.toThrow('untrusted frame');
    await expect(handle({}, { chatId: 'chat', event: { token: 'private' } })).rejects.toThrow('[INVALID_PARAMS]');
    expect(replay.mock.calls.length).toBe(before);
  });

  it('K文件IPC只走按chat/path受控入口，不请求UI replay，每次仍读取文件取票', async () => {
    const input = { chatId: 'chat', path: '/workspace/image.png' };
    const result = { dataUrl: 'data:image/png;base64,AA==', mimeType: 'image/png', byteLength: 1 };
    const before = replay.mock.calls.length;
    // Keep the old replay path viable so mutation fails on the forbidden call, not missing fixture data.
    replay.mockResolvedValue({ media: [{ sourcePath: input.path, path: '/employee/tmp/chats/chat/image.png' }] });
    readMediaFile.mockImplementation(async (_input, read) => read('/employee/tmp/chats/chat/image.png'));
    readFile.mockResolvedValue(result);
    const results = await Promise.all(Array.from({ length: 8 }, () => handlers.get('team:readConversationFile')!({ sender: {} }, input)));
    expect(results).toEqual(Array(8).fill(result));
    expect(readMediaFile).toHaveBeenCalledWith(input, expect.any(Function));
    expect(readFile).toHaveBeenCalledTimes(8);
    expect(readFile).toHaveBeenCalledWith({ chatId: 'chat', path: '/employee/tmp/chats/chat/image.png' });
    expect(replay.mock.calls.length).toBe(before);
  });

  it('inline同样先经受控入口鉴权，撤权不读字节且不透出错误内容', async () => {
    const before = readFile.mock.calls.length;
    readMediaFile.mockRejectedValueOnce(new Error('revoked secret-token'));
    await expect(handlers.get('team:readConversationFile')!({ sender: {} }, { chatId: 'chat', path: 'inline/hash' }))
      .rejects.toThrow('[INTERNAL] Unable to read Team conversation file');
    expect(readFile.mock.calls.length).toBe(before);
  });

  it('CP和adapter错误返回固定IPC错误，不透出凭证/原始内容', async () => {
    replay.mockRejectedValueOnce(new Error('secret-token sdk-content C:/internal'));
    const promise = handle({}, { chatId: 'chat' });
    await expect(promise).rejects.toThrow('[INTERNAL] Unable to replay Team conversation');
    await expect(promise).rejects.not.toThrow('secret-token');
  });
});
