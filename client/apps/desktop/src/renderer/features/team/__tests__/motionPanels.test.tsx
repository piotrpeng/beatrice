// @vitest-environment jsdom
// 列表批量条（ListBatchBar）和数字员工批量条（EmployeeBatchBar）的进退场：取消勾选后先进入 closed 态，animationend 才卸载。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string, o?: { count?: number }) => (o?.count != null ? `${k}:${o.count}` : k) }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn(), get: vi.fn(), patch: vi.fn(), del: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));
vi.mock('../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1', statuses: [], labels: [], properties: [], members: [], employees: [], squads: [], projects: [],
    loaded: true, me: null, refresh: () => {}, status: () => undefined, actorName: () => '', actorAvatar: () => undefined,
  }),
}));

import { BatchToolbar } from '../issue-views/BatchToolbar';
import { ListBatchBar } from '../components/ListToolbar';
import { EmployeeBatchBar } from '../employees/EmployeeListControls';
import type { TeamEmployee } from '../employees/types';

// jsdom 没有 CSS：挂一条退场动画，让条像真环境一样先进入 closed 态
const style = document.createElement('style');
beforeEach(() => {
  style.textContent = '.team-rise[data-state=closed]{animation-name:x}';
  document.head.append(style);
});
afterEach(() => {
  cleanup();
  style.remove();
});

const end = (el: Element) => fireEvent(el, new Event('webkitAnimationEnd', { bubbles: true }));

describe('ListBatchBar', () => {
  const bar = () => screen.queryByRole('toolbar');
  const mount = (count: number) => (
    <ListBatchBar count={count} onClear={() => {}}>
      <button type="button">act</button>
    </ListBatchBar>
  );

  it('清空勾选后先进入 closed 态、「已选 N 项」停在最后一次的数，animationend 才卸载', () => {
    const { rerender } = render(mount(3));
    expect(bar()?.dataset.state).toBe('open');
    expect(bar()?.className).toContain('team-rise');
    rerender(mount(0));
    expect(bar()?.dataset.state).toBe('closed');
    expect(bar()?.getAttribute('aria-label')).toBe('list.selected:3');
    expect(screen.getByText('list.selected:3')).toBeTruthy();
    end(bar()!);
    expect(bar()).toBeNull();
  });

  it('退场到一半又勾上，回到 open 态且数字跟着新值', () => {
    const { rerender } = render(mount(3));
    rerender(mount(0));
    rerender(mount(1));
    expect(bar()?.dataset.state).toBe('open');
    expect(bar()?.getAttribute('aria-label')).toBe('list.selected:1');
  });

  it('没有退场动画就当场卸载', () => {
    style.remove();
    const { rerender } = render(mount(2));
    rerender(mount(0));
    expect(bar()).toBeNull();
  });
});

describe('EmployeeBatchBar', () => {
  const emp = { id: 'e1', name: 'E1', can_manage: true, archived_at: null } as TeamEmployee;
  const bar = () => screen.queryByRole('toolbar', { name: 'batch.label' });
  const mount = (selected: TeamEmployee[]) => <EmployeeBatchBar selected={selected} onClear={() => {}} onDone={() => {}} />;

  it('清空勾选后先进入 closed 态、数字和按钮停在最后一次的选择，animationend 才卸载', () => {
    const { rerender } = render(mount([emp]));
    expect(bar()?.dataset.state).toBe('open');
    expect(bar()?.className).toContain('team-rise');
    expect(bar()?.parentElement?.className).toContain('-translate-x-1/2');
    rerender(mount([]));
    expect(bar()?.dataset.state).toBe('closed');
    expect(screen.getByText('batch.selected:1')).toBeTruthy();
    expect(screen.getByText('actions.archive')).toBeTruthy();
    end(bar()!);
    expect(bar()).toBeNull();
  });
});

describe('BatchToolbar（任务列表的批量条）', () => {
  const tbar = () => screen.queryByRole('toolbar', { name: 'batch.label' });
  const mount = (selected: string[]) => (
    <BatchToolbar spaceId="s1" selected={selected} issues={[]} onClear={() => {}} onDone={() => {}} />
  );

  it('勾选后出现并进入 open 态；取消后先 closed、数字停在最后一次的数，animationend 才卸载', () => {
    const { rerender } = render(mount(['a', 'b']));
    expect(tbar()?.dataset.state).toBe('open');
    expect(tbar()?.className).toContain('team-rise');
    rerender(mount([]));
    expect(tbar()?.dataset.state).toBe('closed');
    expect(screen.getByText('batch.selected:2')).toBeTruthy();
    end(tbar()!);
    expect(tbar()).toBeNull();
  });
});
