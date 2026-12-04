// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, patch, del, confirm } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), del: vi.fn(), confirm: vi.fn() }));
const menus = vi.hoisted(() => ({ renders: new Map<string, number>() }));
vi.mock('../IssueActionsMenu', () => ({
  IssueActionsMenu: ({ issue }: { issue: { id: string } }) => {
    menus.renders.set(issue.id, (menus.renders.get(issue.id) ?? 0) + 1);
    return null;
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get, patch, del, post: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm, confirmThree: vi.fn() }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: true, statuses: [], workflow: null, handlerLabel: () => '', isAllowed: () => true }),
}));

const STATUSES = [
  { id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
  { id: '2', key: 'done', name: 'Done', category: 'done', color: '#0a0', position: 2, is_system: true, archived_at: null },
];
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [],
    properties: [],
    members: [],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: () => '',
  }),
}));

import { useState } from 'react';

import { IssueBoardView, IssueListView } from '../IssueViews';
import type { TeamIssue } from '../types';

function issue(id: string, over: Partial<TeamIssue> = {}): TeamIssue {
  return {
    id, space_id: 's1', number: 1, identifier: `S-${id}`, title: `title ${id}`, description: '', status: 'todo',
    status_category: 'unstarted', status_name: 'Todo', priority: 'none', assignee_type: null, assignee_id: null,
    creator_type: 'member', creator_id: 'u1', parent_id: null, stage: null, project_id: null, position: 1,
    start_date: null, due_date: null, properties: {}, labels: [], revision: 1, last_activity_at: '', created_at: '', updated_at: '',
    ...over,
  };
}

beforeEach(() => {
  get.mockReset().mockResolvedValue([]);
  menus.renders.clear();
});
afterEach(cleanup);

const A = issue('a');
const B = issue('b');
const noop = () => {};
let bump: () => void = () => {};

/** 父组件因为别的状态重渲染：传给视图的 props 引用不变 */
function Host({ kind, issues }: { kind: 'list' | 'board'; issues: TeamIssue[] }) {
  const [, setN] = useState(0);
  bump = () => setN((n) => n + 1);
  return kind === 'list' ? (
    <IssueListView reorderable={false} issues={issues} onOpen={noop} onMove={noop} onPatch={noop} />
  ) : (
    <IssueBoardView issues={issues} onOpen={noop} onMove={noop} onPatch={noop} reorderable={false} />
  );
}

describe.each(['list', 'board'] as const)('%s view re-render slimming', (kind) => {
  it('does not redraw rows / cards when the parent re-renders with the same props', () => {
    render(<Host kind={kind} issues={[A, B]} />);
    expect(menus.renders.get('a')).toBeGreaterThan(0);
    // 先让拖拽库挂载后的那一次收尾渲染走完
    act(() => bump());
    const before = new Map(menus.renders);
    act(() => bump());
    act(() => bump());
    expect(menus.renders).toEqual(before);
  });

  it('redraws only the issue that changed', () => {
    const { rerender } = render(<Host kind={kind} issues={[A, B]} />);
    act(() => bump());
    const before = new Map(menus.renders);
    rerender(<Host kind={kind} issues={[A, { ...B, title: 'renamed' }]} />);
    expect(menus.renders.get('a')).toBe(before.get('a'));
    expect(menus.renders.get('b')).toBeGreaterThan(before.get('b')!);
  });
});
