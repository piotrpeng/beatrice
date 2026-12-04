import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => [] as unknown[]);
const requests = vi.hoisted(() => [] as Array<{ url: URL; req: unknown }>);

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (_c: string, f: unknown) => sent.push(f) } }],
  },
}));
vi.mock('../../awb/controlPlane.js', () => ({ refreshAwbSession: vi.fn(), getAwbControlPlaneUrl: () => 'http://cp' }));
vi.mock('../../awb/store.js', () => ({
  onAwbSessionCredentialsChanged: vi.fn(),
  readAwbSessionCredentials: () => ({ user: 'u1' }),
  resolveAwbControlPlaneUrl: () => 'http://cp',
}));
vi.mock('../teamConversationRuntime.js', () => ({ teamConversationReplay: { acceptLive: vi.fn(async () => {}), invalidateLive: vi.fn() } }));
vi.mock('../teamHttp.js', () => ({ currentTeamEndpoint: () => ({ baseUrl: 'http://cp', token: 't' }) }));
vi.mock('node:http', () => {
  const request = (url: URL) => {
    const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn(), setTimeout: vi.fn() });
    requests.push({ url, req });
    return req;
  };
  return { default: { request }, request };
});

import { parseSseChunk, rendererTeamFrame, teamEventStream } from '../teamEvents';

function respond(index: number, ...frames: string[]): EventEmitter {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding: vi.fn(), resume: vi.fn(), destroy: vi.fn() });
  (requests[index].req as EventEmitter).emit('response', res);
  for (const f of frames) res.emit('data', f);
  return res;
}

describe('parseSseChunk', () => {
  it('parses complete frames, keeps partial tail, skips comments', () => {
    const frames: unknown[] = [];
    const rest = parseSseChunk(
      'data: {"type":"ready"}\n\n: ping\n\ndata: {"type":"issue:created"}\n\ndata: {"ty',
      (f) => frames.push(f),
    );
    expect(frames).toEqual([{ type: 'ready' }, { type: 'issue:created' }]);
    expect(rest).toBe('data: {"ty');
  });
});

describe('Team conversation invalidation', () => {
  it('raw私有事件只通知replay，不向窗口转发SDK正文或账号字段', () => {
    expect(rendererTeamFrame({ type: 'chat:engine_event', user_id: 'user', payload: {
      chat_id: 'chat', seq: 4, generation: 'generation', event: { token: 'do-not-forward', text: 'raw sdk' },
    } })).toEqual({ type: 'chat:engine_event', payload: { chat_id: 'chat', seq: 4, generation: 'generation' } });
    expect(rendererTeamFrame({ type: 'chat:engine_event', payload: { event: {} } })).toBeNull();
  });
});

describe('teamEventStream reconnect', () => {
  afterEach(() => vi.useRealTimers());

  it('sends reset only after a reconnect and never asks the server to replay', () => {
    vi.useFakeTimers();
    teamEventStream.start();
    expect(requests).toHaveLength(1);
    const first = respond(0, 'data: {"type":"ready"}\n\ndata: {"type":"issue:created"}\n\n');
    // 首次连上不 reset：窗口自己拉的数据就是最新的
    expect(sent).toEqual([{ type: 'connection', state: 'open' }, { type: 'issue:created' }]);
    sent.length = 0;

    first.emit('end'); // 断线：通知关闭，退避后重连
    expect(sent).toEqual([{ type: 'connection', state: 'closed' }]);
    vi.advanceTimersByTime(500);
    expect(requests).toHaveLength(2);
    expect(requests[1].url.search).toBe(''); // 没有 after / 游标
    sent.length = 0;
    respond(1, 'data: {"type":"ready"}\n\n');
    expect(sent).toEqual([{ type: 'connection', state: 'open' }, { type: 'reset' }]);
  });
});
