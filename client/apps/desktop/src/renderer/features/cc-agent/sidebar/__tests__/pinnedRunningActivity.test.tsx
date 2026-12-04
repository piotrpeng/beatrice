// @vitest-environment jsdom
// Modified by the Kwork project.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  getStartingSessionIds,
  markSessionStarting,
  resetSessionStartingStoreForTests,
  useStartingSessionIds,
} from '@/lib/sessionStartingStore';
import {
  PinnedSection,
  type PinnedSectionProps,
  type PinnedSidebarEntry,
} from '../sections/PinnedSection';

const view = vi.hoisted(() => ({ mode: 'text' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => false }));
vi.mock('@/hooks/useSidebarCardMode', () => ({
  useSidebarCardMode: () => ({ mode: view.mode, setMode: vi.fn() }),
}));
vi.mock('../SessionItem', () => ({ SessionItem: () => null }));
vi.mock('../SessionCard', () => ({ SessionCard: () => null }));
vi.mock('../CardMasonry', () => ({ CardMasonry: () => null }));
vi.mock('@/components/sidebar/SortableList', () => ({ SortableList: () => null }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
  DropdownMenuLabel: () => null,
  DropdownMenuSeparator: () => null,
}));

const session = (id: string, deviceLinkDeviceId: string | null = null) =>
  ({ id, deviceLinkDeviceId }) as Session;
const entry = (s: Session): PinnedSidebarEntry => ({ kind: 'session', id: s.id, session: s });
const props = (entries: PinnedSidebarEntry[], running: string[] = []): PinnedSectionProps => ({
  sortBy: 'manual',
  onSortByChange: vi.fn(),
  entries,
  allKnownProjects: [],
  renderProject: () => null,
  runningSessionIds: new Set(running),
  attachedSessionIds: new Set(),
  notifications: new Set(),
  onSessionClick: vi.fn(),
  onAction: vi.fn(),
  onRename: vi.fn(),
  onTogglePin: vi.fn(),
  onReorder: vi.fn(),
});
const pin = (container: HTMLElement) => container.querySelector('svg.lucide-pin')?.parentElement;
const isRunning = (container: HTMLElement) =>
  pin(container)?.classList.contains('session-status-breathing');
afterEach(() => {
  cleanup();
  clearRemoteSessionActivity();
  resetSessionStartingStoreForTests();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  view.mode = 'text';
  // The section's collapse is remembered; each case starts expanded.
  localStorage.clear();
});

describe('pinned section running indicator', () => {
  // Regression: an expanded PinnedSection with one running task must stay still.
  // Existing unit coverage expected breathing in both states; exercise the real header toggle.
  it.each(['text', 'list', 'card'])('only pulses while collapsed in %s mode', (mode) => {
    view.mode = mode;
    const entries = [entry(session('pinned'))];
    const { container, rerender } = render(<PinnedSection {...props(entries)} />);
    expect(isRunning(container)).toBe(false);
    rerender(<PinnedSection {...props(entries, ['other'])} />);
    expect(isRunning(container)).toBe(false);
    rerender(<PinnedSection {...props(entries, ['pinned'])} />);
    expect(isRunning(container)).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' }));
    expect(isRunning(container)).toBe(true);
    expect(container.querySelector('svg.session-status-breathing')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' }));
    expect(isRunning(container)).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' }));
    expect(isRunning(container)).toBe(true);
    rerender(<PinnedSection {...props(entries)} />);
    expect(isRunning(container)).toBe(false);
    expect(pin(container)?.getAttribute('aria-hidden')).toBe('true');
  });

  it('includes project children beyond the visible collapse limit', () => {
    const children = Array.from({ length: 25 }, (_, i) => session(`child-${i}`));
    const projectEntry = {
      kind: 'project',
      id: 'project',
      project: { sessions: children },
      displaySessions: children,
    } as PinnedSidebarEntry;
    const { container, rerender } = render(
      <PinnedSection {...props([projectEntry], ['child-24'])} />,
    );
    expect(isRunning(container)).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' }));
    expect(isRunning(container)).toBe(true);
    rerender(<PinnedSection {...props([], ['child-24'])} />);
    expect(container.innerHTML).toBe('');
  });

});
