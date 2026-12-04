// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ employees: [], members: [], actorName: () => '', actorAvatar: () => undefined }),
}));

import { activeEmployees, AgentActivityChip } from '../detail/AgentActivityChip';
import { EXECUTION_LOG_ID } from '../detail/runTime';
import { makeRun } from './runFixtures';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('头部「N 个数字员工工作中」', () => {
  it('没有进行中的运行时不出；已延后的不算', () => {
    const { container } = render(
      <AgentActivityChip issueId="i1" runs={[makeRun({ status: 'completed' }), makeRun({ id: 'r2', status: 'deferred' })]} />,
    );
    expect(container.textContent).toBe('');
  });

  it('一个人写「名字 在工作」，多个人写数量，同一个人的多次运行只算一个', () => {
    render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a' }), makeRun({ id: 'b', status: 'queued' })]} />);
    expect(screen.getByTestId('agent-activity-chip').getAttribute('aria-label')).toContain('agentActivity.workingOne|Eve');
    expect(screen.getByTestId('agent-activity-chip').className).toContain('warning-accent'); // 和卡片上的「工作中」同一种浅橙底胶囊
    cleanup();
    render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a' }), makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob' })]} />);
    expect(screen.getByTestId('agent-activity-chip').getAttribute('aria-label')).toContain('agentActivity.workingMany|2');
  });

  it('只有排队没人在跑时写排队中；有人在跑就写工作中，在跑的排前面', () => {
    render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a', status: 'queued' }), makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob', status: 'dispatched' })]} />);
    expect(screen.getByTestId('agent-activity-chip').getAttribute('aria-label')).toContain('agentActivity.queuedMany|2');
    expect(screen.getByTestId('agent-activity-chip').getAttribute('data-working')).toBeNull();
    expect(screen.getByTestId('agent-activity-chip').className).not.toContain('warning-accent');
    const people = activeEmployees([
      makeRun({ id: 'a', status: 'queued' }),
      makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob', status: 'running' }),
    ]);
    expect(people.map((p) => [p.name, p.working])).toEqual([['Bob', true], ['Eve', false]]);
  });

  it('悬停停 0.5 秒后弹出卡片，列出每个人的状态', () => {
    vi.useFakeTimers();
    render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a' }), makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob', status: 'queued' })]} />);
    fireEvent.mouseEnter(screen.getByTestId('agent-activity-chip').parentElement!);
    act(() => void vi.advanceTimersByTime(600));
    const card = screen.getByRole('dialog');
    expect(card.querySelector('[data-activity-row="e1"]')?.textContent).toContain('agentActivity.running');
    expect(card.querySelector('[data-activity-row="e2"]')?.textContent).toContain('agentActivity.queued');
  });

  it('悬停胶囊能看到在跑的员工名字；运行停了，胶囊跟着消失', () => {
    vi.useFakeTimers();
    const { rerender } = render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a' })]} />);
    fireEvent.mouseEnter(screen.getByTestId('agent-activity-chip').parentElement!);
    act(() => void vi.advanceTimersByTime(600));
    expect(screen.getByRole('dialog').querySelector('[data-activity-row="e1"]')?.textContent).toContain('Eve');
    rerender(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a', status: 'completed' })]} />);
    expect(screen.queryByTestId('agent-activity-chip')).toBeNull();
  });

  it('点胶囊落到时间线里那次运行的块；时间线里没有块时滚到右栏执行日志（照 Multica #9451）', () => {
    const block = document.createElement('div');
    block.dataset.inlineRun = 'a';
    block.scrollIntoView = vi.fn();
    const log = document.createElement('div');
    log.id = EXECUTION_LOG_ID;
    log.scrollIntoView = vi.fn();
    document.body.append(block, log);
    try {
      const { unmount } = render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a' })]} />);
      fireEvent.click(screen.getByTestId('agent-activity-chip'));
      expect(block.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
      expect(log.scrollIntoView).not.toHaveBeenCalled();
      unmount();
      // 另一次运行在时间线里没有块（也没有登记过的时间线可滚）：退回执行日志
      render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'b' })]} />);
      fireEvent.click(screen.getByTestId('agent-activity-chip'));
      expect(log.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    } finally {
      block.remove();
      log.remove();
    }
  });

  it('悬停卡里点某个人，跳到他自己那次运行', () => {
    vi.useFakeTimers();
    const block = document.createElement('div');
    block.dataset.inlineRun = 'b';
    block.scrollIntoView = vi.fn();
    document.body.append(block);
    try {
      render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a' }), makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob', status: 'queued' })]} />);
      fireEvent.mouseEnter(screen.getByTestId('agent-activity-chip').parentElement!);
      act(() => void vi.advanceTimersByTime(600));
      fireEvent.click(screen.getByRole('button', { name: 'agentActivity.jump|Bob' }));
      expect(block.scrollIntoView).toHaveBeenCalled();
    } finally {
      block.remove();
    }
  });
});
