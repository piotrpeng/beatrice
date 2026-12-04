// @vitest-environment jsdom
// Modified by the Kwork project.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RightSidebarToggle } from '../RightSidebarToggle';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => cleanup());

/** 按钮里那个 svg 的 lucide 类名 —— 拿它认图标比认 path 数据稳。 */
function iconClass(): string {
  const button = screen.getByRole('button');
  return button.querySelector('svg')?.getAttribute('class') ?? '';
}

describe('RightSidebarToggle', () => {
  it('draws the icon at 16 outside the Windows caption row', () => {
    render(<RightSidebarToggle collapsed onToggle={vi.fn()} />);
    const svg = screen.getByRole('button').querySelector('svg');
    expect(svg?.getAttribute('width')).toBe('16');
    expect(svg?.getAttribute('height')).toBe('16');
  });

  it('says which way the panel is about to go', () => {
    // 折叠时那一下是"把面板收进来"、展开时是"把面板收回去"，文案只说动作 ——
    // 不说方位词，面板换侧后那些词会说谎。
    const { unmount } = render(<RightSidebarToggle collapsed onToggle={vi.fn()} />);
    expect(screen.getByLabelText('contentHeader.expandPanel')).toBeTruthy();
    unmount();

    render(<RightSidebarToggle collapsed={false} onToggle={vi.fn()} />);
    expect(screen.getByLabelText('contentHeader.collapsePanel')).toBeTruthy();
  });

  it('toggles on click', () => {
    const onToggle = vi.fn();
    render(<RightSidebarToggle collapsed onToggle={onToggle} />);
    fireEvent.click(screen.getByRole('button'));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('draws ZCode’s open/close pair on the right edge', () => {
    // 用户口径：图标照 ZCode。ZCode 用的是同源的 `PanelRightOpen/Close` —— 折叠画
    // "要收进来"、展开画"要收回去"，不是两个静态的方位图标。
    const { unmount } = render(<RightSidebarToggle collapsed onToggle={vi.fn()} />);
    expect(iconClass()).toContain('lucide-panel-right-open');
    unmount();

    render(<RightSidebarToggle collapsed={false} onToggle={vi.fn()} />);
    expect(iconClass()).toContain('lucide-panel-right-close');
  });

  it('mirrors the pair to the left edge when the panel sits there', () => {
    // 面板贴左是我们多出来的维度（ZCode 的面板只能贴右），不能只照搬右侧那半边。
    const { unmount } = render(
      <RightSidebarToggle collapsed side="left" onToggle={vi.fn()} />,
    );
    expect(iconClass()).toContain('lucide-panel-left-open');
    unmount();

    render(<RightSidebarToggle collapsed={false} side="left" onToggle={vi.fn()} />);
    expect(iconClass()).toContain('lucide-panel-left-close');
  });

  it('is clickable inside the pointer-events-none overlay', () => {
    // 窗口顶栏浮层整块 pointer-events-none，按钮自己不吃事件就点不动。
    render(<RightSidebarToggle collapsed onToggle={vi.fn()} />);
    expect(screen.getByRole('button').className).toContain('pointer-events-auto');
  });
  it('caption 模式吃窗口控制按钮的 footprint：28px 直角、同 hover、图标 14', () => {
    // Windows 顶栏：两个开关与 min/max/close 连成一排，footprint、图标与 hover
    // 手感必须一致（ZCode 的 Windows 顶栏同款）；默认仍是 28px 圆角盒。
    render(<RightSidebarToggle collapsed onToggle={vi.fn()} captionSpacing />);
    const cap = screen.getByRole('button').className;
    expect(cap).toContain('h-7 w-7');
    expect(screen.getByRole('button').querySelector('svg')?.getAttribute('width')).toBe('14');
    expect(cap).toContain('rounded-none');
    expect(cap).toContain('hover:bg-titlebar-control-hover');
    cleanup();

    render(<RightSidebarToggle collapsed onToggle={vi.fn()} />);
    const dflt = screen.getByRole('button').className;
    expect(dflt).toContain('h-7');
    expect(dflt).toContain('rounded-full');
    expect(dflt).toContain('hover:bg-titlebar-button-hover');
  });
});

