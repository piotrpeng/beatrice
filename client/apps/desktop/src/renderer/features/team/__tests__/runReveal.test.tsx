// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, del: vi.fn(), patch: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: () => 'Alice',
    actorAvatar: () => undefined,
  }),
}));

import { teamQueryClient } from '../query/client';
import { InlineRunBlock } from '../issues/detail/InlineRunBlock';
import { NewRunIdsContext } from '../issues/detail/runMotion';
import { Timeline } from '../issues/detail/Timeline';
import type { TeamComment, TeamIssue, TimelineEntry } from '../issues/types';
import { makeRun } from '../issues/__tests__/runFixtures';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const root: TimelineEntry = {
  id: 'root', issue_id: 'i1', space_id: 's1', author_type: 'member', author_id: 'u1', content: 'hello', type: 'comment', comment_type: 'comment',
  parent_id: null, thread_root_id: 'root', resolved_at: null, resolved_by_type: null, resolved_by_id: null, conclusion_comment_id: null,
  source_run_id: null, revision: 1, deleted_at: null, created_at: '2026-10-24T10:00:00Z', updated_at: '2026-10-24T10:00:00Z', reactions: [], attachments: [],
} as unknown as TimelineEntry & TeamComment;
const entries = [root];

const setTokens = (tokens: Record<string, string>) => {
  for (const [name, value] of Object.entries(tokens)) document.documentElement.style.setProperty(`--motion-${name}`, value);
};
const animate = vi.fn((..._args: unknown[]) => ({ cancel: vi.fn() }));
let reduced = false;
beforeEach(() => {
  post.mockReset().mockResolvedValue({});
  get.mockReset().mockResolvedValue([]);
  teamQueryClient.clear();
  animate.mockClear();
  reduced = false;
  Object.defineProperty(Element.prototype, 'animate', { configurable: true, writable: true, value: animate });
  // 时长、曲线读 globals.css 的 --motion-* token（jsdom 不挂样式表，这里按 tokens.css 的值设上）
  setTokens({ instant: '80ms', fast: '150ms', 'ease-out': 'cubic-bezier(0.16, 1, 0.3, 1)' });
  window.matchMedia = ((q: string) => ({ matches: reduced && q.includes('reduce'), addEventListener() {}, removeEventListener() {} })) as never;
});
afterEach(() => {
  cleanup();
  delete (Element.prototype as { animate?: unknown }).animate;
});

const run = (id: string, over = {}) => makeRun({ id, status: 'queued', trigger_comment_id: 'root', created_at: `2026-10-24T10:00:0${id.slice(1)}Z`, ...over });
const timeline = (runs: ReturnType<typeof run>[], runsLoaded = true) => (
  <Timeline issue={ISSUE} entries={entries} runs={runs} runsLoaded={runsLoaded} supplements={{}} onChanged={() => {}} />
);
/** 动画落在哪个元素上、时长多少 */
const played = () => animate.mock.calls.map(([, opts], i) => ({ el: animate.mock.contexts[i] as HTMLElement, duration: (opts as { duration: number }).duration }));

describe('时间线里执行卡片的浮现', () => {
  it('进页面时已有的卡片不动', () => {
    render(timeline([run('r1')]));
    expect(document.querySelector('[data-inline-run="r1"]')).toBeTruthy();
    expect(animate).not.toHaveBeenCalled();
  });

  it('运行列表还没取回来时不记已知：取回来的首批不当成新到', () => {
    const { rerender } = render(timeline([], false));
    rerender(timeline([run('r1')], true));
    expect(document.querySelector('[data-inline-run="r1"]')).toBeTruthy();
    expect(animate).not.toHaveBeenCalled();
  });

  it('之后新到的一张浮上来一次（150ms、上移 4px），再重渲染不重复', () => {
    const { rerender } = render(timeline([run('r1')]));
    rerender(timeline([run('r1'), run('r2')]));
    expect(played()).toHaveLength(1);
    expect(played()[0].el.getAttribute('data-inline-run')).toBe('r2');
    expect(played()[0].duration).toBe(150);
    expect(animate.mock.calls[0][0]).toEqual([
      { opacity: 0, transform: 'translateY(4px)' },
      { opacity: 1, transform: 'translateY(0)' },
    ]);
    rerender(timeline([run('r1'), run('r2')]));
    rerender(timeline([run('r1'), run('r2'), run('r3')]));
    expect(played().map((p) => p.el.getAttribute('data-inline-run'))).toEqual(['r2', 'r3']);
  });

  it('同一张卡片状态变了，只闪状态那一小块（瞬时档 80ms）', () => {
    const { rerender } = render(timeline([run('r1')]));
    rerender(timeline([run('r1', { status: 'running' })]));
    expect(played()).toHaveLength(1);
    expect(played()[0].el.hasAttribute('data-run-status')).toBe(true);
    expect(played()[0].el.closest('[data-inline-run]')?.getAttribute('data-inline-run')).toBe('r1');
    expect(played()[0].duration).toBe(80);
  });

  it('虚拟行第一次挂载（含滚回来重新挂载）不动，哪怕这个 id 是本次会话新到的', () => {
    const ids = new Set(['r2']);
    const mount = () => render(
      <NewRunIdsContext.Provider value={ids}>
        <InlineRunBlock run={run('r2')} onChanged={() => {}} />
      </NewRunIdsContext.Provider>,
    );
    mount().unmount();
    mount().unmount();
    expect(animate).not.toHaveBeenCalled();
  });

  it('减弱动效时不动（token 全档归零）', () => {
    reduced = true;
    setTokens({ instant: '0ms', fast: '0ms' });
    const { rerender } = render(timeline([run('r1')]));
    rerender(timeline([run('r1'), run('r2')]));
    rerender(timeline([run('r1'), run('r2', { status: 'running' })]));
    expect(animate).not.toHaveBeenCalled();
  });
});
