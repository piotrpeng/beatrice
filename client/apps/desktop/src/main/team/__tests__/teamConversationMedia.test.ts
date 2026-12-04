import { describe, expect, it, vi } from 'vitest';
import type { TeamEngineAdapter } from '@cindy/maker-core';
import { TeamConversationReplayService, type TeamRawConversationEvent, type TeamRawConversationPage } from '../teamConversation';
import { compactStreamDeltas } from '../../../shared/teamConversation';

vi.mock('../../../shared/teamConversation.js', async original => ({
  ...await original<typeof import('../../../shared/teamConversation')>(), compactStreamDeltas: vi.fn(() => { throw new Error('media must not compact UI history'); }),
}));

const mapping = (path: string, sourcePath = '/work/image.png') => ({ type: 'team_media', source_path: sourcePath, path, mime: 'image/png' });
function page(events: Record<string, unknown>[], after = 0, generation = 'g1'): TeamRawConversationPage {
  return { events: events.map((event, index): TeamRawConversationEvent => ({ chat_id: 'chat', run_id: 'run', engine: 'claude',
    seq: after + index + 1, run_seq: after + index + 1, generation, direction: 'inbound', event, created_at: '2026-11-01T00:00:00Z' })),
  next_cursor: after + events.length, high_watermark: after + events.length, generation, revision: 1 };
}
function harness() {
  let scope = 'account';
  const adapter: TeamEngineAdapter = { start: vi.fn(() => []), accept: vi.fn(() => [{ type: 'text' as const, data: { text: 'delta', isFinal: false } }]),
    finish: vi.fn(() => []), reset: vi.fn(), dispose: vi.fn() };
  const fetchPage = vi.fn<(chatId: string, after: number) => Promise<TeamRawConversationPage>>();
  const clearMedia = vi.fn();
  const service = new TeamConversationReplayService({ createAdapter: () => adapter, fetchPage, clearMedia, getScope: () => scope, preferCache: true });
  return { service, fetchPage, adapter, clearMedia, setScope: (value: string) => { scope = value; } };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('Team media reads without UI replay', () => {
  it('K concurrent reads share cold hydration, never call replay/compact or construct a snapshot', async () => {
    const h = harness();
    h.fetchPage.mockResolvedValueOnce(page([{ type: 'sdk' }, mapping('/chat/image.png')]));
    const replay = vi.spyOn(h.service, 'replay');
    const read = vi.fn(async (target: string) => target);
    const paths = await Promise.all(Array.from({ length: 12 }, () => h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read)));
    expect(paths).toEqual(Array(12).fill('/chat/image.png'));
    expect(h.fetchPage).toHaveBeenCalledTimes(1);
    expect(replay).not.toHaveBeenCalled();
    expect(compactStreamDeltas).not.toHaveBeenCalled();
    // A subsequent UI replay still has to construct its first snapshot. No media request owns one.
    const states = (h.service as unknown as { chats: Map<string, { lastSnapshot?: unknown }> }).chats;
    expect(states.get('chat')?.lastSnapshot).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(12);
  });

  it('warm reads do not slice/iterate UI history, anchors, or change sets', async () => {
    const h = harness();
    h.fetchPage.mockResolvedValueOnce(page([{ type: 'sdk' }, mapping('/chat/image.png')]));
    await h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, async path => path);
    const states = (h.service as unknown as { chats: Map<string, { events: unknown[]; anchors: unknown[]; turnChangeSets: Map<string, unknown> }> }).chats;
    const state = states.get('chat')!;
    const deny = () => { throw new Error('media must not construct full UI history'); };
    Object.defineProperty(state.events, 'slice', { value: deny });
    Object.defineProperty(state.events, Symbol.iterator, { value: deny });
    Object.defineProperty(state.anchors, 'slice', { value: deny });
    Object.defineProperty(state.turnChangeSets, 'values', { value: deny });
    h.fetchPage.mockResolvedValueOnce(page([], 2));
    expect(await h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, async path => path)).toBe('/chat/image.png');
    expect(compactStreamDeltas).not.toHaveBeenCalled();
  });

  it('reads arriving while cold HTTP hydration is pending still share the same scoped flight', async () => {
    const h = harness();
    const pending = deferred<TeamRawConversationPage>();
    h.fetchPage.mockReturnValueOnce(pending.promise);
    const read = vi.fn(async (target: string) => target);
    const first = h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read);
    await vi.waitFor(() => expect(h.fetchPage).toHaveBeenCalledTimes(1));
    const second = h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read);
    pending.resolve(page([mapping('/chat/image.png')]));
    expect(await Promise.all([first, second])).toEqual(['/chat/image.png', '/chat/image.png']);
    expect(h.fetchPage).toHaveBeenCalledTimes(1);
  });

  it('each later read reconciles events again, including inline paths, and revocation prevents byte access', async () => {
    const h = harness();
    h.fetchPage.mockResolvedValueOnce(page([mapping('/chat/image.png')]));
    const read = vi.fn(async (target: string) => target);
    await h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read);
    h.fetchPage.mockRejectedValueOnce(new Error('access revoked'));
    await expect(h.service.readMediaFile({ chatId: 'chat', path: 'inline/hash' }, read)).rejects.toThrow('access revoked');
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 1]]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('generation changes rebuild controlled mappings without returning an old target', async () => {
    const h = harness();
    h.fetchPage.mockResolvedValueOnce(page([mapping('/chat/old.png')]));
    const read = vi.fn(async (target: string) => target);
    await h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read);
    h.fetchPage.mockResolvedValueOnce(page([], 1, 'g2')).mockResolvedValueOnce(page([mapping('/chat/new.png')], 0, 'g2'));
    expect(await h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read)).toBe('/chat/new.png');
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 1], ['chat', 0]]);
  });

  it('branch reset drops removed mapping and uses the latest surviving mapping', async () => {
    const h = harness();
    h.fetchPage.mockResolvedValueOnce(page([mapping('/chat/kept.png'), mapping('/chat/removed.png')]));
    const read = vi.fn(async (target: string) => target);
    await h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read);
    h.fetchPage.mockResolvedValueOnce(page([{ type: 'team_branch_reset', cutoff_seq: 1, anchor_run_id: 'run', mode: 'after' }], 2));
    expect(await h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read)).toBe('/chat/kept.png');
  });

  it('account changes during reconciliation prevent inline reads and do not reuse the old flight', async () => {
    const h = harness();
    const pending = deferred<TeamRawConversationPage>();
    h.fetchPage.mockReturnValueOnce(pending.promise);
    const read = vi.fn(async (target: string) => target);
    const old = h.service.readMediaFile({ chatId: 'chat', path: 'inline/hash' }, read);
    const rejected = expect(old).rejects.toThrow('account changed');
    await vi.waitFor(() => expect(h.fetchPage).toHaveBeenCalledTimes(1));
    h.setScope('other-account');
    h.fetchPage.mockResolvedValueOnce(page([]));
    await h.service.readMediaFile({ chatId: 'chat', path: 'inline/new' }, read);
    pending.resolve(page([]));
    await rejected;
    expect(read.mock.calls).toEqual([['inline/new']]);
  });

  it.each(['account', 'dispose', 'generation', 'branch'] as const)('does not publish bytes after %s invalidation during file read', async change => {
    const h = harness();
    h.fetchPage.mockResolvedValueOnce(page([mapping('/chat/image.png')]));
    const bytes = deferred<string>();
    const read = vi.fn(() => bytes.promise);
    const result = h.service.readMediaFile({ chatId: 'chat', path: '/work/image.png' }, read);
    const rejected = expect(result).rejects.toThrow();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    if (change === 'account') h.setScope('other');
    else if (change === 'dispose') h.service.dispose();
    else {
      h.fetchPage.mockResolvedValueOnce(change === 'generation' ? page([], 1, 'g2') :
        page([{ type: 'team_branch_reset', cutoff_seq: 0, anchor_run_id: 'run', mode: 'after' }], 1));
      if (change === 'generation') h.fetchPage.mockResolvedValueOnce(page([], 0, 'g2'));
      await h.service.readMediaFile({ chatId: 'chat', path: 'inline/new' }, async () => 'new');
    }
    bytes.resolve('private bytes');
    await rejected;
  });
});
