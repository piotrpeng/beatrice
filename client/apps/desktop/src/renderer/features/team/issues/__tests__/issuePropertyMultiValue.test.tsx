// @vitest-environment jsdom
// 任务详情里的「多行文本」「多个链接」自定义属性：从「添加字段」点出来编辑框直接弹开；回车加条目、点 × 移除；非 http(s) 链接被拦下。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { value?: string }) => (o?.value ? `${k}:${o.value}` : k), i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [
      { id: 'pNote', space_id: 's1', name: 'acc-备注', type: 'multi_text', description: '', config: {}, position: 1, archived_at: null },
      { id: 'pLink', space_id: 's1', name: 'acc-链接', type: 'multi_url', description: '', config: {}, position: 2, archived_at: null },
    ],
    members: [],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: null,
    refresh: () => {},
    status: () => undefined,
    actorName: () => '',
  }),
}));
vi.mock('../../workflows/IssueFlowCard', () => ({ IssueFlowCard: () => null }));
vi.mock('../../goals/GoalBits', () => ({ GoalPicker: () => <button>goal-picker</button> }));
vi.mock('../detail/BlockedOn', () => ({ BlockedOnField: () => null }));
vi.mock('../detail/DuplicatesSection', () => ({ MarkDuplicateDialog: () => null }));
vi.mock('../detail/ExecutionLog', () => ({ LatestRunChip: () => null }));
vi.mock('../pickers', async (orig) => ({
  ...((await orig()) as object),
  StatusPicker: () => <button>status-picker</button>,
  AssigneePicker: () => <button>assignee-picker</button>,
  ProjectPicker: () => <button>project-picker</button>,
}));

import { IssueProperties } from '../detail/IssueProperties';
import type { TeamIssue } from '../types';

const issue = (properties: Record<string, unknown> = {}): TeamIssue =>
  ({
    id: 'i1', space_id: 's1', identifier: 'ACM-1', status: 'todo', priority: 'none', assignee_type: null, assignee_id: null,
    project_id: null, parent_id: null, stage: null, start_date: null, due_date: null, labels: [], properties, goal: null,
  }) as unknown as TeamIssue;

function mount(i: TeamIssue, onChange = vi.fn()) {
  const view = (x: TeamIssue) => (
    <MemoryRouter>
      <IssueProperties issue={x} onChange={onChange} />
    </MemoryRouter>
  );
  const r = render(view(i));
  return { onChange, update: (x: TeamIssue) => r.rerender(view(x)) };
}

async function addField(name: string) {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'detail.addField' }), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole('menuitem', { name }));
}

beforeEach(() => {
  teamQueryClient.clear();
});
afterEach(cleanup);

describe('multi-line text and multi-link properties on the issue', () => {
  it('a multi-line text property opened from 添加字段 takes entries on Enter and removes them with ×', async () => {
    const { onChange, update } = mount(issue());
    await addField('acc-备注');
    const note = await screen.findByRole('textbox', { name: 'acc-备注' });
    note.focus();
    fireEvent.change(note, { target: { value: '第一条' } });
    fireEvent.keyDown(note, { key: 'Enter' });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ properties: { pNote: ['第一条'] } })));
    update(issue({ pNote: ['第一条'] }));

    const again = await screen.findByRole('textbox', { name: 'acc-备注' });
    again.focus();
    fireEvent.change(again, { target: { value: '第二条' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ properties: { pNote: ['第一条', '第二条'] } })));
    update(issue({ pNote: ['第一条', '第二条'] }));

    fireEvent.click(await screen.findByRole('button', { name: 'property.removeItem:第一条' }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ properties: { pNote: ['第二条'] } })));
  });

  it('a multi-link property from 添加字段 refuses a link that is not http(s) and says why', async () => {
    const { onChange } = mount(issue());
    await addField('acc-链接');
    const link = await screen.findByRole('textbox', { name: 'acc-链接' });
    link.focus();
    fireEvent.change(link, { target: { value: 'ftp://acc.example.com' } });
    fireEvent.keyDown(link, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('property.urlScheme');
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ properties: expect.objectContaining({ pLink: expect.anything() }) }));
  });
});
