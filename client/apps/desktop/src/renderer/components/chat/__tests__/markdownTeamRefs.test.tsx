// @vitest-environment jsdom
// Solo 回复里的团队引用：`mention://issue|project/<id>` 链接和裸任务编号渲染成任务 / 项目卡片，点了进 Team 详情。
import { fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../ChatSessionFileContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ChatSessionFileContext')>()),
  useChatSessionFile: () => ({ sessionId: 's1', workingDir: '', origin: { kind: 'local' } }),
}));
vi.mock('@/features/team/useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));
const get = vi.fn();
vi.mock('@/features/team/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/team/api')>()),
  teamApi: { get: (...a: unknown[]) => get(...a) },
}));

import { resetIssueRefCacheForTest } from '@/features/team/issues/issueRefs';
import { teamQueryClient } from '@/features/team/query/client';
import { MarkdownRenderer } from '../MarkdownRenderer';

function Where() {
  return <div data-testid="at">{useLocation().pathname}</div>;
}

const view = (content: string, renderRichAnswers = true) =>
  render(
    <MemoryRouter initialEntries={['/cc-agent']}>
      <Routes>
        <Route path="*" element={<><MarkdownRenderer workingDir="" content={content} renderRichAnswers={renderRichAnswers} /><Where /></>} />
      </Routes>
    </MemoryRouter>,
  );

const SPACES = [
  { id: 's1', name: 'Demo', slug: 'demo', role: 'owner', issue_prefix: 'ABC' },
  { id: 's2', name: 'A', slug: 'a', role: 'member', issue_prefix: 'DUP' },
  { id: 's3', name: 'B', slug: 'b', role: 'member', issue_prefix: 'DUP' },
];

beforeEach(() => {
  get.mockReset();
  resetIssueRefCacheForTest();
  teamQueryClient.clear();
  get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces') return SPACES;
    if (path.startsWith('/team/v1/spaces/s1/issues?q=')) return { issues: [{ id: 'u1', identifier: 'ABC-12', title: '修按钮' }] };
    if (/\/spaces\/s[23]\/issues\?q=/.test(path)) throw new Error('looked up an ambiguous prefix');
    if (path === '/team/v1/issues/u1') return { id: 'u1', space_id: 's1', identifier: 'ABC-12', title: '修按钮', status: 'todo' };
    if (path === '/team/v1/projects/p1') return { id: 'p1', space_id: 's1', title: '官网改版', icon: '' };
    if (path === '/team/v1/spaces/s1/projects') return [{ id: 'p1', title: '官网改版', icon: '' }];
    if (path === '/team/v1/goals/g1') {
      return { id: 'g1', space_id: 's1', title: '11 月底上线', description: '官网改版按期上线', status: 'running', owner_type: 'employee', owner_id: 'e1', due_date: '2026-11-30' };
    }
    if (path.startsWith('/team/v1/spaces/s1/employees')) return [{ id: 'e1', name: '小研', avatar: '' }];
    if (path.startsWith('/team/v1/issues/') || path.startsWith('/team/v1/projects/')) throw new Error('404');
    return [];
  });
});

const lookups = () => get.mock.calls.map(([p]) => String(p));

describe('Solo answers: team references', () => {
  it('turns a bare identifier with a unique prefix into an issue chip that opens it in Team', async () => {
    const { container, getByTestId } = view('见 ABC-12，还有 DUP-1');
    await waitFor(() => expect(container.querySelector('[data-mention="issue"]')?.textContent).toContain('修按钮'));
    expect(container.textContent).toContain('DUP-1');
    expect(lookups().some((p) => /\/spaces\/s[23]\//.test(p))).toBe(false);
    fireEvent.click(container.querySelector('[data-mention="issue"]')!);
    expect(getByTestId('at').textContent).toBe('/team/s1/issues/u1');
  });

  it('renders written issue and project links as chips, and plain text when the target is gone', async () => {
    const { container } = view('[ABC-12](mention://issue/u1) / [官网](mention://project/p1) / [X-1](mention://issue/gone)');
    await waitFor(() => expect(container.querySelector('[data-mention="project"]')?.textContent).toContain('官网改版'));
    await waitFor(() => expect(container.querySelector('[data-mention="issue"]')?.textContent).toContain('修按钮'));
    expect(container.querySelector('[data-team-ref="issue"]')?.textContent).toBe('X-1');
  });

  it('shows the title once when the answer repeats it next to the reference', async () => {
    const { container } = view('| 任务 | 优先级 |\n| --- | --- |\n| ABC-12：修按钮 | 紧急 |\n\n另见 [ABC-12](mention://issue/u1) 修按钮。');
    await waitFor(() => expect(container.querySelectorAll('[data-mention="issue"]').length).toBe(2));
    await waitFor(() => expect(container.textContent!.split('修按钮').length - 1).toBe(2));
    container.querySelectorAll('[data-mention="issue"]').forEach((chip) => expect(chip.textContent).toContain('修按钮'));
  });

  it('does not touch identifiers outside assistant answers', async () => {
    const { container } = view('见 ABC-12', false);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector('[data-mention]')).toBeNull();
    expect(lookups()).toEqual([]);
  });
});

describe('Solo answers: goal references', () => {
  it('renders a goal link as status icon + title, hover shows status, owner and due date, click opens the goal', async () => {
    const { container, getByTestId, findByText } = view('关联 [目标](mention://goal/g1)');
    await waitFor(() => expect(container.querySelector('[data-mention="goal"]')?.textContent).toBe('11 月底上线'));
    const chip = container.querySelector('[data-mention="goal"]')!;
    fireEvent.mouseEnter(chip.parentElement!);
    const card = (await findByText('status.running', {}, { timeout: 2000 })).closest('[data-hover-card="goal"]')!;
    expect(card.textContent).toContain('11 月底上线');
    expect(card.textContent).toContain('小研');
    expect(card.textContent).toContain('2026-11-30');
    fireEvent.click(chip);
    expect(getByTestId('at').textContent).toBe('/team/s1/goals/g1');
  });
});
