// @vitest-environment jsdom
// Modified by the Kwork project.

import { useMemo, type ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FeatureSidebarSlotProvider, useRegisterSidebarUpper, useOwnTopNavScrollableRows } from '@/features/feature-context';
import type { SidebarPeekState } from '@/hooks/useSidebarPeek';
import { Sidebar } from '../Sidebar';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useTaskListMode } from '@/hooks/useTaskListMode';

const mocks = vi.hoisted(() => ({
  isSecondaryWindow: true,
}));

vi.mock('@/lib/secondaryWindow', () => ({
  isSecondaryWindow: () => mocks.isSecondaryWindow,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/features/cc-agent/sidebar/conversationSearchContext', () => ({
  ConversationSearchProvider: ({ children }: { children: ReactNode }) => (
    <div data-testid="conversation-search-provider">{children}</div>
  ),
}));

vi.mock('../SidebarTopNav', () => ({
  SidebarTopNav: () => <div data-testid="sidebar-top-nav" />,
}));

vi.mock('../UpdateBanner', () => ({
  UpdateBanner: () => null,
}));

vi.mock('../UserInfoSection', () => ({
  UserInfoSection: () => null,
}));

vi.mock('../SidebarQuotaEntry', () => ({
  SidebarQuotaEntry: () => null,
}));

function UpperProbe() {
  return <div data-testid="sidebar-upper" />;
}

function InboxModeProbe() {
  const { mode } = useTaskListMode();
  return <output>{mode}</output>;
}

function RegisterUpper({ taskList }: { taskList: boolean }) {
  const upper = useMemo(() => taskList ? <InboxModeProbe /> : <UpperProbe />, [taskList]);
  useRegisterSidebarUpper(upper);
  useOwnTopNavScrollableRows(taskList);
  return null;
}

interface HarnessProps {
  isCollapsed: boolean;
  isRail?: boolean;
  peekState?: SidebarPeekState | null;
  forceMountFeatureContent?: boolean;
  taskList?: boolean;
}

function Harness({
  isCollapsed,
  isRail = false,
  peekState = null,
  forceMountFeatureContent = false,
  taskList = false,
}: HarnessProps) {
  return (
    <FeatureSidebarSlotProvider isCollapsed={peekState != null ? false : isCollapsed || isRail}>
      <RegisterUpper taskList={taskList} />
      <Sidebar
        isCollapsed={isCollapsed}
        isRail={isRail}
        peekState={peekState}
        forceMountFeatureContent={forceMountFeatureContent}
      />
    </FeatureSidebarSlotProvider>
  );
}

describe('Sidebar secondary-window lazy feature content', () => {
  beforeEach(() => {
    mocks.isSecondaryWindow = true;
  });

  it('does not mount hidden task-list content until a secondary sidebar expands', () => {
    const view = render(<Harness isCollapsed />);

    expect(screen.queryByTestId('conversation-search-provider')).toBeNull();
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    view.rerender(<Harness isCollapsed={false} />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it('unmounts the task-list content when the secondary sidebar is hidden again', () => {
    const view = render(<Harness isCollapsed={false} />);
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();

    view.rerender(<Harness isCollapsed />);
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    view.rerender(<Harness isCollapsed={false} />);
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it('keeps feature content mounted in a secondary rail sidebar', () => {
    render(<Harness isCollapsed={false} isRail />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it('keeps the feature owner mounted for a hidden new-task sidebar', () => {
    render(<Harness isCollapsed forceMountFeatureContent />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it.each<SidebarPeekState>(['peeking', 'peekClosing', 'pinning'])(
    'keeps feature content mounted while the secondary sidebar is %s',
    (peekState) => {
      render(<Harness isCollapsed peekState={peekState} />);

      expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
      expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
    },
  );

  it("preserves the primary window's collapsed mounting behavior", () => {
    mocks.isSecondaryWindow = false;

    render(<Harness isCollapsed />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });
});

it('places the Solo toggle in the fixed top row and switches the registered sidebar', () => {
  act(() => setDataOwnerGeneration('test-owner'));
  const view = render(<Harness isCollapsed={false} taskList />);
  try {
    const toggle = screen.getByRole('button', { name: 'ccAgent.sidebar.taskListMode.enterInbox' });
    expect(toggle.closest('[class*="h-[46px]"]')).toBeTruthy();
    expect(screen.getByText('tasks')).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('inbox')).toBeTruthy();

    view.rerender(<Harness isCollapsed={false} taskList isRail />);
    expect(screen.queryByRole('button', { name: 'ccAgent.sidebar.taskListMode.leaveInbox' })).toBeNull();
  } finally {
    view.unmount();
    localStorage.removeItem('kwork.solo-inbox.view:test-owner');
    act(() => setDataOwnerGeneration(null));
  }
});
