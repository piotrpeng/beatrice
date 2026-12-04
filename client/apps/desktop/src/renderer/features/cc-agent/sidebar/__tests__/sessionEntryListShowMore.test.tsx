// @vitest-environment jsdom

/**
 * SessionEntryList 的「显示更多」渐进展开 —— 用户可见行为回归(不是源码形状断言)。
 *
 * 钉住三条:初始只露上限条数;每点一次页脚多露 SESSION_LIST_REVEAL_STEP 条;
 * 全部露出后按钮消失。之前是「显示全部」一次摊开,2026-09 改为渐进 +5。
 */

import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
}));

// 行探针:只登记「哪些会话被渲染成行」,不拖进 SessionItem/SessionCard 的全套依赖。
vi.mock('../SessionItem', () => ({
  SessionItem: ({ session }: { session: { id: string } }) =>
    createElement('div', { 'data-testid': 'row', 'data-id': session.id }),
  hasSessionSelectionModifier: () => false,
}));
vi.mock('../SessionCard', () => ({
  SessionCard: ({ session }: { session: { id: string } }) =>
    createElement('div', { 'data-testid': 'row', 'data-id': session.id }),
}));
vi.mock('../AutomationSessionGroupItem', () => ({
  AutomationSessionGroupItem: () => null,
}));

import { SessionEntryList } from '../SessionEntryList';

const noop = () => {};

function makeSession(index: number): Session {
  const iso = new Date(Date.parse('2026-09-20T12:00:00.000Z') - index * 3_600_000).toISOString();
  return {
    id: `s-${index}`,
    title: `普通会话 ${index}`,
    status: 'active',
    source: 'desktop',
    createdAt: iso,
    updatedAt: iso,
    userSendAt: iso,
    pinnedAt: null,
    sdkSessionId: null,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    workingDir: '/repo',
    _count: { messages: 1 },
  } as unknown as Session;
}

function renderList(count: number) {
  return render(
    createElement(SessionEntryList, {
      sessions: Array.from({ length: count }, (_, i) => makeSession(i)),
      activeSessionId: undefined,
      runningSessionIds: new Set<string>(),
      attachedSessionIds: new Set<string>(),
      notifications: new Set<string>(),
      scheduleSessionIndex: new Map(),
      onSessionClick: noop,
      onAction: noop,
      onRename: noop,
      onTogglePin: noop,
      onScheduleAction: noop,
      collapsible: true,
      collapseLimit: 5,
    }),
  );
}

function rowIds() {
  return screen.getAllByTestId('row').map((el) => el.getAttribute('data-id'));
}

afterEach(cleanup);

describe('SessionEntryList 显示更多', () => {
  it('初始只露上限条数,每点一次多露 5 条', () => {
    renderList(13);

    expect(rowIds()).toEqual(['s-0', 's-1', 's-2', 's-3', 's-4']);
    expect(screen.getByText(/showMoreSessions/)).toBeTruthy();

    fireEvent.click(screen.getByText(/showMoreSessions/));
    expect(rowIds()).toHaveLength(10);
    expect(screen.getByText(/showMoreSessions/)).toBeTruthy();

    fireEvent.click(screen.getByText(/showMoreSessions/));
    expect(rowIds()).toHaveLength(13);
  });

  it('全部露出后按钮消失', () => {
    renderList(8);

    fireEvent.click(screen.getByText(/showMoreSessions/));
    expect(rowIds()).toHaveLength(8);
    expect(screen.queryByText(/showMoreSessions/)).toBeNull();
  });

  it('不超过上限的列表不渲染页脚按钮', () => {
    renderList(5);

    expect(rowIds()).toHaveLength(5);
    expect(screen.queryByText(/showMoreSessions/)).toBeNull();
  });
});
