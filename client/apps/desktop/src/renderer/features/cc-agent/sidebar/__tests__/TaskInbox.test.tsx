// @vitest-environment jsdom
// Modified by the Kwork project.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { TaskInbox, type TaskInboxProps } from '../TaskInbox';

vi.mock('../SessionCard', () => ({ SessionCard: () => null }));
vi.mock('../SessionItem', () => ({
  SessionItem: ({ session }: { session: Session }) => <span>{session.title}</span>,
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', () => ({
  getRemoteSessionActivity: () => undefined,
  useRemoteSessionActivityRevision: () => 0,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const task = (id: string, extra: Partial<Session> = {}): Session => ({
  id, title: id, status: 'active', updatedAt: '2026-11-25T07:00:00Z', ...extra,
} as Session);

function props(sessions: Session[]): TaskInboxProps {
  const running = new Set(['working']);
  return {
    owner: 'owner', sessions, followingIds: new Set(), runningSessionIds: running,
    notifications: new Set(), attachedSessionIds: new Set(),
    priorityContext: {
      runningSessionIds: running, attentionSessionIds: new Set(), waitingSessionIds: new Set(),
    },
    onSessionClick: vi.fn(), onAction: vi.fn(), onRename: vi.fn(), onTogglePin: vi.fn(),
  };
}

it('renders the four upstream sections and opens Pending by default', () => {
  const { container } = render(<TaskInbox {...props([
    task('AWB task', { workingDir: 'awb://project' }),
    task('working', { workingDir: 'ssh://host/repo' }),
    task('archived', { status: 'archived' }),
  ])} />);
  const sections = Array.from(container.querySelectorAll('[data-task-inbox-section]'));
  expect(sections.map(section => section.getAttribute('data-task-inbox-section')))
    .toEqual(['inbox', 'working', 'snoozed', 'archived']);
  expect(sections.map(section => within(section as HTMLElement).getByRole('button').getAttribute('aria-expanded')))
    .toEqual(['true', 'false', 'false', 'false']);
  expect(within(sections[0] as HTMLElement).getByText('AWB task')).toBeTruthy();
  expect(within(sections[1] as HTMLElement).getByRole('button').textContent).toMatch(/1$/);
  fireEvent.click(within(sections[0] as HTMLElement).getByRole('button'));
  expect(within(sections[0] as HTMLElement).getByRole('button').getAttribute('aria-expanded')).toBe('false');
});

it('uses the same account snooze records and keeps archived tasks discoverable', () => {
  localStorage.setItem('cc-agent.solo-inbox.snoozes:owner', JSON.stringify({
    delayed: { since: Date.now(), until: Number.MAX_SAFE_INTEGER },
    invalid: { since: Number.MAX_SAFE_INTEGER, until: Number.MAX_SAFE_INTEGER },
  }));
  render(<TaskInbox {...props([task('delayed'), task('invalid'), task('restored', { status: 'archived' })])} />);
  expect(screen.getByRole('button', { name: /inbox\.snoozed1$/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /inbox\.archived1$/ })).toBeTruthy();
  expect(screen.getByText('invalid')).toBeTruthy();
});
