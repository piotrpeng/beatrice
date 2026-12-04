// @vitest-environment jsdom
// Modified by the Kwork project.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConversationSearch } from '@/features/cc-agent/sidebar/ConversationSearchBox';
import { searchConversations } from '@/lib/conversationSearchService';
import type { ConversationSearchResponse } from '../../shared/conversationSearch';
import type { ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import {
  consumeConversationSearchRequest,
  requestConversationSearch,
  useConversationSearchRequest,
} from '@/state/conversationSearchRequest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/conversationSearchService', () => ({ searchConversations: vi.fn() }));

function deferred() {
  let resolve!: (value: ConversationSearchResponse) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ConversationSearchResponse>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function page(id?: string): ConversationSearchResponse {
  return {
    query: 'needle',
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
    results: id
      ? [
          {
            session: {
              id,
              title: id,
              agentKind: 'cc',
              status: 'active',
              workingDir: '/repo',
              userSendAt: null,
              createdAt: '2026-09-01',
              updatedAt: '2026-09-01',
              _count: { messages: 1 },
            },
            matchKind: 'title',
            titleMatchIndices: [],
            titleScore: 1,
            contentHit: null,
            contentHits: [],
            rankScore: 1,
          },
        ]
      : [],
  };
}
function mount() {
  return renderHook(
    ({ projects }) =>
      useConversationSearch({ enabled: true, navigate: vi.fn(), allKnownProjects: projects }),
    { initialProps: { projects: [] as ProjectNode[] } },
  );
}
async function start(view: ReturnType<typeof mount>) {
  act(() => view.result.current.setQuery('needle'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
}
const ids = (view: ReturnType<typeof mount>) =>
  view.result.current.results.map((item) => item.session.id);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(searchConversations).mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin' },
  });
});
afterEach(() => {
  cleanup();
  consumeConversationSearchRequest();
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'electronAPI');
});

// 「对话」组菜单：真实请求 store + 搜索 hook 要把组内任务 id 作为显式范围发出去，
// 重置筛选不解锁、空组不退化成全局搜索。已有用例只覆盖全局 / 项目搜索。
describe('dialogue group search scope', () => {
  it('keeps group searches scoped through filter reset, then unlocks back to global search', async () => {
    vi.mocked(searchConversations).mockResolvedValue(page());
    const view = renderHook(() => useConversationSearch({
      enabled: true, navigate: vi.fn(), allKnownProjects: [],
      projectFilterRequest: useConversationSearchRequest(),
    }));
    act(() => requestConversationSearch({
      kind: 'session-group', groupName: 'Chat',
      sessionIds: ['remote-dialogue', 'local-dialogue', 'local-dialogue'],
    }));
    expect(view.result.current.lockedProjectKey).toBeNull();
    expect(view.result.current.lockedSessionGroupName).toBe('Chat');
    act(() => view.result.current.resetFilters());
    act(() => view.result.current.setQuery('needle'));
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    const [request] = vi.mocked(searchConversations).mock.calls[0];
    expect(request.filters?.sessionIds).toEqual(['local-dialogue', 'remote-dialogue']);
    act(() => view.result.current.clearLock());
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(vi.mocked(searchConversations).mock.lastCall?.[0].filters?.sessionIds).toBeNull();
    expect(view.result.current.lockedSessionGroupName).toBeNull();
  });

  it('does not expand an empty group into a global search', async () => {
    vi.mocked(searchConversations).mockResolvedValue(page());
    const view = renderHook(() => useConversationSearch({
      enabled: true, navigate: vi.fn(), allKnownProjects: [],
      projectFilterRequest: useConversationSearchRequest(),
    }));
    act(() => requestConversationSearch({ kind: 'session-group', groupName: 'Chat', sessionIds: [] }));
    act(() => view.result.current.setQuery('needle'));
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(vi.mocked(searchConversations).mock.lastCall?.[0].filters?.sessionIds).toEqual([]);
  });
});

describe('conversation search request lifecycle', () => {
  it.each(['keyword', 'hybrid'])(
    'settles on the hybrid page whichever of the two finishes first (%s first)',
    async (first) => {
      const keyword = deferred();
      const hybrid = deferred();
      vi.mocked(searchConversations).mockImplementation((request) =>
        request.semanticMode === 'keyword' ? keyword.promise : hybrid.promise,
      );
      const view = mount();
      await start(view);
      if (first === 'keyword') {
        await act(async () => keyword.resolve(page('keyword')));
        expect(ids(view)).toEqual(['keyword']);
        await act(async () => hybrid.resolve(page('semantic')));
      } else {
        await act(async () => hybrid.resolve(page('semantic')));
        expect(ids(view)).toEqual(['semantic']);
        await act(async () => keyword.resolve(page('keyword')));
      }
      expect(ids(view)).toEqual(['semantic']);
      expect(view.result.current.status).toBe('done');
    },
  );

  it.each(['hit', 'empty', 'failure'])(
    'waits for the hybrid %s after an early empty keyword page',
    async (outcome) => {
      const hybrid = deferred();
      vi.mocked(searchConversations).mockImplementation((request) =>
        request.semanticMode === 'keyword' ? Promise.resolve(page()) : hybrid.promise,
      );
      const view = mount();
      act(() => view.result.current.setQuery('needle'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(900);
      });
      expect(view.result.current.status).toBe('searching');
      await act(async () => {
        if (outcome === 'failure') hybrid.reject(new Error('offline'));
        else hybrid.resolve(page(outcome === 'hit' ? 'semantic' : undefined));
      });
      expect(view.result.current.status).toBe('done');
      expect(ids(view)).toEqual(outcome === 'hit' ? ['semantic'] : []);
    },
  );

  it.each(['keyword', 'hybrid'])('keeps the successful page when %s fails', async (failed) => {
    vi.mocked(searchConversations).mockImplementation((request) =>
      request.semanticMode === failed
        ? Promise.reject(new Error('offline'))
        : Promise.resolve(page('hit')),
    );
    const view = mount();
    await start(view);
    expect(view.result.current.status).toBe('done');
    expect(ids(view)).toEqual(['hit']);
  });

  it('reports failure only when both pages fail', async () => {
    vi.mocked(searchConversations).mockRejectedValue(new Error('offline'));
    const view = mount();
    await start(view);
    expect(view.result.current.status).toBe('error');
  });

  it('ignores both late pages after the query is cleared', async () => {
    const keyword = deferred();
    const hybrid = deferred();
    vi.mocked(searchConversations).mockImplementation((request) =>
      request.semanticMode === 'keyword' ? keyword.promise : hybrid.promise,
    );
    const view = mount();
    await start(view);
    act(() => view.result.current.setQuery(''));
    await act(async () => {
      keyword.resolve(page('old'));
      hybrid.resolve(page('old'));
    });
    expect(view.result.current.status).toBe('idle');
    expect(view.result.current.results).toEqual([]);
  });

  it('does not search again when a sidebar refresh only reorders the selected sessions', async () => {
    vi.mocked(searchConversations).mockResolvedValue(page('hit'));
    const project = {
      projectKey: 'local:/repo',
      workingDir: '/repo',
      scope: 'local',
      sessions: [{ id: 'a' }, { id: 'b' }],
    } as ProjectNode;
    const view = mount();
    view.rerender({ projects: [project] });
    act(() => view.result.current.setProjectSelection(['local:/repo']));
    await start(view);
    view.rerender({ projects: [{ ...project, sessions: [...project.sessions].reverse() }] });
    expect(view.result.current.status).toBe('done');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(searchConversations).toHaveBeenCalledTimes(2);
    view.rerender({ projects: [{ ...project, sessions: [project.sessions[0]] }] });
    expect(view.result.current.status).toBe('searching');
  });
});
