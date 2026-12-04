// @vitest-environment jsdom
// 侧栏会话行的归档两步确认：第一下出红色「归档」胶囊，4 秒不操作自动撤回；第二下才归档。
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import i18n from '@/i18n';
import type { Session } from '@/lib/ccAgent.types';
vi.mock('@/contexts/WorktreeContext', () => ({
  useWorktreeForSession: () => null,
  useRefreshWorktreeForSession: () => async () => {},
  useWorktrees: () => ({}),
}));

import { SessionItem } from '../SessionItem';

const session = {
  id: 's1',
  title: 'Alpha',
  status: 'active',
  pinnedAt: null,
  deviceLinkDeviceId: null,
  workdir: '/workspace',
  messageCount: 3,
} as unknown as Session;

const pill = () => screen.queryByRole('button', { name: '归档' });

function renderRow(onAction = vi.fn()) {
  render(
    <SessionItem
      session={session}
      isActive={false}
      isRunning={false}
      hasAttentionNotification={false}
      onClick={vi.fn()}
      onAction={onAction}
      onRename={vi.fn()}
      onTogglePin={vi.fn()}
    />,
  );
  return onAction;
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await i18n.changeLanguage('en');
});

describe('侧栏会话行的归档确认', () => {
  it('第一下出红色「归档」胶囊；4 秒不操作撤回；撤回后只点一下不归档', () => {
    const onAction = renderRow();
    fireEvent.click(screen.getByRole('button', { name: '归档' }));
    const confirm = pill();
    expect(confirm).toBeTruthy();
    expect(onAction).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(confirm!.isConnected).toBe(false);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('第二下（点胶囊）才归档，发 archive-now', () => {
    const onAction = renderRow();
    fireEvent.click(screen.getByRole('button', { name: '归档' }));
    fireEvent.click(pill()!);
    expect(onAction).toHaveBeenCalledWith('s1', 'archive-now');
  });

  it('已归档的会话行上「取消归档」直接发 unarchive，不走两步确认', () => {
    const onAction = vi.fn();
    render(
      <SessionItem
        session={{ ...session, status: 'archived' } as Session}
        isActive={false}
        isRunning={false}
        hasAttentionNotification={false}
        onClick={vi.fn()}
        onAction={onAction}
        onRename={vi.fn()}
        onTogglePin={vi.fn()}
      />,
    );
    expect(pill()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取消归档' }));
    expect(onAction).toHaveBeenCalledWith('s1', 'unarchive');
  });
});
