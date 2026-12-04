// @vitest-environment jsdom
// Modified by the Kwork project.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { EmptyState } from '../EmptyState';

afterEach(() => cleanup());

function renderEmptyState(
  onAddSubagentsTab = vi.fn(),
  onAddSideChatTab = vi.fn(),
) {
  return render(
    <EmptyState
      onAddFileTab={vi.fn()}
      onAddSideChatTab={onAddSideChatTab}
      onAddReviewTab={vi.fn()}
      onAddSubagentsTab={onAddSubagentsTab}
      onAddBackgroundTasksTab={vi.fn()}
      onAddBrowserTab={vi.fn()}
      onAddTerminalTab={vi.fn()}
    />,
  );
}

describe('EmptyState add-more hint', () => {
  it('renders a non-interactive hint for the existing top add button', () => {
    renderEmptyState();

    const hint = screen.getByText('rightSidebar.tabs.empty.addMoreHint');
    expect(hint.tagName).toBe('P');
    expect(hint.closest('button')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'rightSidebar.tabs.empty.addMoreHint' }),
    ).toBeNull();
  });
});

describe('EmptyState 面板收束(2026-08)', () => {
  it('不再渲染任何插件页签入口(插件面板只从插件页进入)', () => {
    renderEmptyState();
    expect(screen.queryByText('rightSidebar.tabs.empty.pluginGroup')).toBeNull();
    expect(screen.queryByText('rightSidebar.tabs.empty.pluginSub')).toBeNull();
  });

  it('提供 Subagent 工作区快捷入口', () => {
    const onAddSubagentsTab = vi.fn();
    renderEmptyState(onAddSubagentsTab);
    fireEvent.click(screen.getByText('rightSidebar.tabs.empty.openSubagents'));
    expect(onAddSubagentsTab).toHaveBeenCalledOnce();
  });

  // 空态这份清单是独立硬编码的,加了「+」菜单不会自动带上它 —— 辅助对话上线时
  // 就漏在这里(2026-08-31 实报)。
  it('提供辅助对话快捷入口', () => {
    const onAddSideChatTab = vi.fn();
    renderEmptyState(vi.fn(), onAddSideChatTab);
    fireEvent.click(screen.getByText('rightSidebar.tabs.empty.openSideChat'));
    expect(onAddSideChatTab).toHaveBeenCalledOnce();
  });
});
