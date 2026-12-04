// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TerminalToggleButton } from '../TerminalToggleButton';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => cleanup());

describe('TerminalToggleButton', () => {
  it('toggles on click', () => {
    const onToggle = vi.fn();
    render(<TerminalToggleButton active={false} onToggle={onToggle} />);
    fireEvent.click(screen.getByLabelText('rightSidebar.terminal.showPanel'));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('says "show" when hidden and "hide" when shown', () => {
    // 文案只说当前动作，用户不必自己从图标推断按下去会发生什么。
    const { unmount } = render(<TerminalToggleButton active={false} onToggle={vi.fn()} />);
    expect(screen.getByLabelText('rightSidebar.terminal.showPanel')).toBeTruthy();
    unmount();

    render(<TerminalToggleButton active onToggle={vi.fn()} />);
    expect(screen.getByLabelText('rightSidebar.terminal.hidePanel')).toBeTruthy();
  });

  it('marks itself expanded only while the panel is showing', () => {
    const { unmount } = render(<TerminalToggleButton active={false} onToggle={vi.fn()} />);
    expect(
      screen.getByLabelText('rightSidebar.terminal.showPanel').getAttribute('aria-expanded'),
    ).toBe('false');
    unmount();

    render(<TerminalToggleButton active onToggle={vi.fn()} />);
    expect(
      screen.getByLabelText('rightSidebar.terminal.hidePanel').getAttribute('aria-expanded'),
    ).toBe('true');
  });

  it('is clickable inside the no-drag overlay (pointer-events-auto)', () => {
    // 顶层浮层整块是 no-drag 且叠在面板之上；按钮若不吃 pointer-events，点它会落到
    // 下面的东西上 —— 与 RightSidebarToggle 同一处约束。
    render(<TerminalToggleButton active={false} onToggle={vi.fn()} />);
    expect(screen.getByLabelText('rightSidebar.terminal.showPanel').className).toContain(
      'pointer-events-auto',
    );
  });

  it('draws the boxed terminal icon, not the bare one', () => {
    // 用户口径：图标照 ZCode。ZCode 的终端开关是 `SquareTerminal`（方框里一个提示符），
    // 不是裸 `Terminal` —— 它与右栏那个方框系图标同一族，两个开关并排才是一套。
    // lucide 给每个图标一个固定类名，拿它断言比拿 path 数据稳。
    render(<TerminalToggleButton active={false} onToggle={vi.fn()} />);
    const svg = screen.getByLabelText('rightSidebar.terminal.showPanel').querySelector('svg');
    expect(svg?.getAttribute('class')).toContain('lucide-square-terminal');
  });

  it('draws the icon at 16 outside the Windows caption row', () => {
    render(<TerminalToggleButton active={false} onToggle={vi.fn()} />);
    const svg = screen.getByLabelText('rightSidebar.terminal.showPanel').querySelector('svg');
    expect(svg?.getAttribute('width')).toBe('16');
    expect(svg?.getAttribute('height')).toBe('16');
  });
  it('caption 模式吃窗口控制按钮的 footprint：28px 直角、同 hover、图标 14', () => {
    // Windows 顶栏：两个开关与 min/max/close 连成一排，footprint、图标与 hover
    // 手感必须一致（ZCode 的 Windows 顶栏同款）；默认（mac 浮层）仍是 28px 圆角盒。
    render(<TerminalToggleButton active={false} onToggle={vi.fn()} captionSpacing />);
    const cap = screen.getByLabelText('rightSidebar.terminal.showPanel').className;
    expect(cap).toContain('h-7 w-7');
    expect(screen.getByLabelText('rightSidebar.terminal.showPanel').querySelector('svg')?.getAttribute('width')).toBe('14');
    expect(cap).toContain('rounded-none');
    expect(cap).toContain('hover:bg-titlebar-control-hover');
    cleanup();

    render(<TerminalToggleButton active={false} onToggle={vi.fn()} />);
    const dflt = screen.getByLabelText('rightSidebar.terminal.showPanel').className;
    expect(dflt).toContain('h-7');
    expect(dflt).toContain('rounded-md');
    expect(dflt).toContain('hover:bg-titlebar-button-hover');
  });
});

