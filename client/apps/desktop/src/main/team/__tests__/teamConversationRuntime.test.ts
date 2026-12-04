import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
const { handlers, request, soloWrite, makerConstructor, sessionConstructor, sent, account } = vi.hoisted(() => ({
  sent: [[], []] as unknown[][], account: { user: 'fake-user' },
  handlers: new Map<string, (...args: unknown[]) => unknown>(), request: vi.fn(),
  soloWrite: vi.fn(() => { throw new Error('Solo persistence must not run'); }),
  makerConstructor: vi.fn(() => { throw new Error('Solo Maker must not be constructed'); }),
  sessionConstructor: vi.fn(() => { throw new Error('Solo Session must not be constructed'); }),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: () => sent.map(frames => ({ isDestroyed: () => false,
    webContents: { send: (_channel: string, frame: unknown) => frames.push(frame) } })) }, dialog: {}, Notification: class {}, shell: {} }));
vi.mock('../../messagePersistBroadcaster.js', () => new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : soloWrite) }));
vi.mock('../../localDb/ipc/messages.js', () => new Proxy({}, { get: () => soloWrite }));
vi.mock('../../localDb/index.js', () => new Proxy({}, { get: () => soloWrite }));
vi.mock('../../../../../../packages/maker-core/src/maker.js', () => ({ Maker: makerConstructor }));
vi.mock('../../../../../../packages/maker-core/src/session.js', () => ({ Session: sessionConstructor }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../awb/controlPlane.js', () => ({ refreshAwbSession: vi.fn() }));
vi.mock('../employeeWorkspace.js', () => ({}));
vi.mock('../../secondary-windows.js', () => ({}));
vi.mock('../../awb/folderZip.js', () => ({}));
vi.mock('../../awb/importLocalFolder.js', () => ({}));
vi.mock('../../mcp-apps/sandboxProtocol.js', () => ({}));
vi.mock('../../awb/store.js', () => ({
  onAwbSessionCredentialsChanged: vi.fn(() => () => {}),
  readAwbSessionCredentials: () => ({ operator: 'fake-operator', user: account.user, nodeId: 'fake-node' }),
  resolveAwbControlPlaneUrl: () => 'https://cp.example',
}));
vi.mock('../../notificationService.js', () => ({ showTeamInboxToast: vi.fn() }));
vi.mock('../teamHttp.js', () => ({ TEAM_METHODS: ['GET', 'POST'], TeamHttpError: class extends Error {},
  assertTeamPath: (value: string) => value, teamRequest: request,
}));

import { snapshotOf } from '../../../test/vitest/teamConversationReplay';
import { Maker, Session } from '@cindy/maker-core';
import { registerTeamIpc } from '../ipc';
import { teamConversationReplay } from '../teamConversationRuntime';
import { projectTeamEngineFrame } from '../teamEvents';
import type { TeamRawConversationEvent, TeamRawConversationPage } from '../teamConversation';
import type { TeamConversationReplayResult } from '../../../shared/teamConversation';

function raw(seq: number, event: Record<string, unknown>, engine: 'claude' | 'codex' = 'claude'): TeamRawConversationEvent {
  return { chat_id: 'stream-chat', run_id: 'stream-run', generation: 'g1', engine, seq, run_seq: seq,
    direction: 'inbound', event, created_at: '2026-10-30T12:00:00Z' };
}
function page(events: TeamRawConversationEvent[], cursor = events.at(-1)?.seq ?? 0, generation = 'g1'): TeamRawConversationPage {
  return { events, next_cursor: cursor, high_watermark: cursor, generation, revision: 1 };
}
const replay = (afterSeq = 0, reset = false) => handlers.get('team:replayConversation')!({ sender: {} },
  { chatId: 'stream-chat', afterSeq, ...(reset ? { reset: true } : {}) }) as Promise<TeamConversationReplayResult>;
const stream = (event: TeamRawConversationEvent) => projectTeamEngineFrame({ type: 'chat:engine_event',
  user_id: 'private-user', payload: { ...event, token: 'private-token', bytes: 'raw-byte-secret' } });

registerTeamIpc();

describe('production Team replay IPC → runtime → actual adapter', () => {
  afterEach(() => {
    teamConversationReplay.dispose();
    request.mockReset();
    for (const frames of sent) frames.length = 0;
    account.user = 'fake-user';
  });

  it.each(['claude', 'codex'] as const)('production %s SSE持续adapter→两窗口IPC缓存不fetch，冷回放一致且poll仍补洞', async engine => {
    const answer = (text: string, id: string) => engine === 'claude'
      ? { type: 'assistant', uuid: id, session_id: 'sdk-session', message: {
        role: 'assistant', id, model: 'claude', content: [{ type: 'text', text }],
      } }
      : { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: {
        id, type: 'agentMessage', text, phase: 'final_answer',
      } } };
    const rows = [raw(1, { type: 'team_run_started', fresh_execution: true }, engine),
      raw(2, answer('first', 'one'), engine), raw(3, answer('second', 'two'), engine),
      raw(4, { type: 'team_run_finished', status: 'completed' }, engine)];
    request.mockResolvedValue(page([], 4)).mockResolvedValueOnce(page(rows.slice(0, 1)));
    const initial = snapshotOf(await replay(0, true));
    for (const event of rows.slice(1)) await stream(event);
    expect(request).toHaveBeenCalledTimes(1);
    const [a, b] = (await Promise.all([replay(1), replay(1)])).map((r) => snapshotOf(r));
    expect(request).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    await stream(rows[2]);
    expect(snapshotOf(await replay(1)).events).toEqual(a.events);
    expect(request).toHaveBeenCalledTimes(1);
    expect(a.events.filter(row => row.event.type === 'text').map(row => (row.event.data as { text: string }).text)).toEqual(['first', 'second']);
    expect(sent[0]).toEqual(sent[1]);
    expect(sent[0]).toHaveLength(4);
    expect(sent[0][0]).toEqual({ type: 'chat:engine_event', payload: { chat_id: 'stream-chat', seq: 2, generation: 'g1' } });
    for (const forbidden of ['private-token', 'raw-byte-secret', 'private-user']) {
      expect(JSON.stringify([a, sent])).not.toContain(forbidden);
    }
    request.mockResolvedValueOnce(page([], 4));
    expect((await replay(4)).next_cursor).toBe(4);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith('GET', '/team/v1/chats/stream-chat/events?after_seq=4&limit=2000');
    request.mockResolvedValueOnce(page(rows));
    const cold = snapshotOf(await replay(0, true));
    expect(cold.events).toEqual([...initial.events, ...a.events]);
    expect(cold.anchors).toEqual(a.anchors);
  });

  it('production Codex SSE图片原始bytes留main，IPC仅有受控媒体引用', async () => {
    request.mockResolvedValueOnce(page([raw(1, { type: 'team_run_started' }, 'codex')]));
    await replay();
    const bytes = 'iVBORw0KGgo=';
    await stream(raw(2, { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: {
      type: 'imageGeneration', id: 'image', status: 'completed', result: bytes,
    } } }, 'codex'));
    const result = snapshotOf(await replay(1));
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).toContain('team-media://');
    expect(JSON.stringify([result, sent])).not.toContain(bytes);
    expect(JSON.stringify([result, sent])).not.toContain('private-token');
  });

  it('production SSE gap与离线失联强制HTTP补洞，不能用落后窗口缓存遮住缺口', async () => {
    const rows = [raw(1, { type: 'team_run_started' }), raw(2, { type: 'team_history_message', message: { type: 'text', content: 'missing' } }),
      raw(3, { type: 'team_run_finished', status: 'completed' })];
    request.mockResolvedValueOnce(page(rows.slice(0, 1)));
    await replay();
    await stream(rows[2]);
    request.mockResolvedValueOnce(page(rows.slice(1)));
    const recovered = snapshotOf(await replay(1));
    expect(request).toHaveBeenCalledTimes(2);
    expect(recovered.next_cursor).toBe(3);
    expect(recovered.events.find(row => row.event.type === 'text')?.event.data).toMatchObject({ text: 'missing' });
    teamConversationReplay.invalidateLive();
    request.mockResolvedValueOnce(page([], 3));
    await replay(1);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('production SSE generation变化由HTTP从零重建，多窗口reset race不重复投影', async () => {
    request.mockResolvedValueOnce(page([raw(1, { type: 'team_run_started' })]));
    await replay();
    const changed = { ...raw(2, { type: 'team_run_started' }), run_id: 'new-run', run_seq: 1, generation: 'g2' };
    await stream(changed);
    const rows = [raw(1, { type: 'team_run_started' }), changed];
    request.mockResolvedValueOnce(page([changed], 2, 'g2')).mockResolvedValueOnce(page(rows, 2, 'g2'));
    expect(await replay(1)).toMatchObject({ generation: 'g2', reset: true, next_cursor: 2 });
    let release!: (value: TeamRawConversationPage) => void;
    request.mockImplementationOnce(() => new Promise<TeamRawConversationPage>(resolve => { release = resolve; }));
    const a = replay(0, true);
    const b = replay(0, true);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    // A cold reset drops the racing raw event and records an HTTP reconciliation requirement.
    await stream({ ...raw(3, { type: 'team_run_finished', status: 'completed' }), run_id: 'new-run', run_seq: 2, generation: 'g2' });
    request.mockResolvedValueOnce(page([], 2, 'g2'));
    release(page(rows, 2, 'g2'));
    const [first, second] = await Promise.all([a, b]);
    expect(second).toEqual(first);
    expect(request.mock.calls.slice(-2)).toEqual([
      ['GET', '/team/v1/chats/stream-chat/events?after_seq=0&limit=2000'],
      ['GET', '/team/v1/chats/stream-chat/events?after_seq=2&limit=2000'],
    ]);
  });

  it('production 冷hydrate期间大量SSE不积压raw，账户变化在途响应不进窗口', async () => {
    let release!: (value: TeamRawConversationPage) => void;
    request.mockImplementationOnce(() => new Promise<TeamRawConversationPage>(resolve => { release = resolve; }));
    const pending = replay();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const rows = [raw(1, { type: 'team_run_started' }), raw(2, { type: 'team_run_finished', status: 'completed' })];
    await Promise.all(Array.from({ length: 1000 }, () => stream(rows[1])));
    expect(request).toHaveBeenCalledTimes(1);
    release(page(rows.slice(0, 1)));
    expect((await pending).next_cursor).toBe(1);
    request.mockResolvedValueOnce(page(rows.slice(1)));
    expect((await replay(1)).next_cursor).toBe(2);
    const windowsBefore = sent.map(frames => frames.length);
    account.user = 'other-user';
    await stream(raw(3, { type: 'team_run_finished', status: 'completed' }));
    // Old connection frames must be guarded by the connection generation before dispatch.
    await projectTeamEngineFrame({ type: 'chat:engine_event', payload: rows[1] }, () => false);
    expect(sent.map(frames => frames.length)).toEqual(windowsBefore.map(count => count + 1));
    request.mockImplementationOnce(async () => { account.user = 'third-user'; return page(rows); });
    await expect(replay()).rejects.toThrow('Unable to replay Team conversation');
  });
  it('转换CP完整事件回到Team响应，Solo实例和写库调用为0', async () => {
    const events = [
      { type: 'team_run_started', fresh_execution: true },
      { type: 'assistant', uuid: 'assistant-uuid', session_id: 'sdk-session', message: {
        role: 'assistant', id: 'message', model: 'claude', content: [{ type: 'text', text: 'native reply' }],
      } },
      { type: 'team_run_finished', status: 'completed' },
    ].map((event, index) => ({ chat_id: 'chat', run_id: 'run', generation: 'g1', engine: 'claude',
      seq: index + 1, run_seq: index + 1, direction: 'inbound', event, created_at: '2026-10-30T12:00:00Z' }));
    request.mockResolvedValueOnce({ events, next_cursor: 3, high_watermark: 3, generation: 'g1', revision: 1 });
    const result = await handlers.get('team:replayConversation')!({ sender: {} }, { chatId: 'chat', reset: true }) as {
      events: Array<{ event: { type: string; data: { text?: string } } }>; reset: boolean;
    };
    expect(request).toHaveBeenCalledWith('GET', '/team/v1/chats/chat/events?after_seq=0&limit=2000');
    expect(result.events.find(row => row.event.type === 'text')?.event.data.text).toBe('native reply');
    expect(result.reset).toBe(true);
    expect(Maker).toBe(makerConstructor);
    expect(Session).toBe(sessionConstructor);
    expect(soloWrite).not.toHaveBeenCalled();
    expect(makerConstructor).not.toHaveBeenCalled();
    expect(sessionConstructor).not.toHaveBeenCalled();
    teamConversationReplay.dispose();
  });

  it('通用Team request不能读取聊天文件票或返回token/node URL', async () => {
    const count = request.mock.calls.length;
    for (const target of ['/team/v1/chats/chat/file-access', '/team/v1/chats/chat/file-access/?path=image.png',
      '/team/v1/chats/chat/%66ile-access', '/team/v1/chats/chat/file-access#ignored']) {
      await expect(handlers.get('team:request')!({ sender: {} }, 'POST', target, { path: 'image.png' }))
        .rejects.toThrow('[INVALID_PARAMS] Use Team conversation image reader');
    }
    expect(request.mock.calls.length).toBe(count);
  });

  it('通用Team request不能绕过replay直接取SDK raw', async () => {
    const count = request.mock.calls.length;
    await expect(handlers.get('team:request')!({ sender: {} }, 'GET', '/team/v1/chats/chat/events?after_seq=0')).rejects.toThrow('Use Team conversation replay');
    expect(request.mock.calls.length).toBe(count);
  });

  it('只有发起读请求的窗口能取消它，位置内跳转继续读，刷新和崩溃时清理', async () => {
    const sender = new EventEmitter();
    const other = new EventEmitter();
    const id = '1d9039d2-0edf-4379-86be-ad076c09482e';
    const start = () => handlers.get('team:request')!({ sender }, 'GET', '/team/v1/inbox/unread-summary', null, id);
    const cancel = (owner: EventEmitter) => handlers.get('team:request-cancel')!({ sender: owner }, id);
    request.mockImplementation((_method, _path, _body, signal: AbortSignal) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })));

    let pending = start();
    const first = request.mock.lastCall?.[3] as AbortSignal;
    cancel(other);
    sender.emit('did-start-navigation', {}, '', true, true);
    expect(first.aborted).toBe(false);
    cancel(sender);
    await expect(pending).rejects.toThrow('aborted');

    pending = start();
    sender.emit('did-start-navigation', {}, '', false, true);
    await expect(pending).rejects.toThrow('aborted');
    pending = start();
    sender.emit('render-process-gone');
    await expect(pending).rejects.toThrow('aborted');
    pending = start();
    sender.emit('destroyed');
    await expect(pending).rejects.toThrow('aborted');
  });
});
