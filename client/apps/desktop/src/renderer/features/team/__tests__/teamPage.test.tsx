// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import { useScrollRestore } from '../components/scrollRestore';
import { TeamPage } from '../components/TeamPage';

function observeWidth(width: number) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private cb: ResizeObserverCallback) {}
      observe() {
        this.cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      disconnect() {}
    },
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TeamPage 属性栏', () => {
  it('宽页面常驻属性栏，不出开关', () => {
    observeWidth(1400);
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.properties' })).toBeNull();
  });

  it('中等宽度的页面属性栏收窄到 240px，仍然常驻', () => {
    observeWidth(900);
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('240px');
    expect(screen.queryByRole('button', { name: 'settings.properties' })).toBeNull();
  });

  it('Ctrl+/ 开关属性栏：宽页面收起后出「属性」开关，再按回来；输入框里不触发', () => {
    observeWidth(1400);
    render(<TeamPage title="t" aside={<div>props</div>}><input aria-label="box" /></TeamPage>);
    fireEvent.keyDown(screen.getByLabelText('box'), { key: '/', code: 'Slash', ctrlKey: true });
    expect(screen.getByText('props')).toBeTruthy();
    fireEvent.keyDown(window, { key: '/', code: 'Slash', ctrlKey: true });
    expect(screen.queryByText('props')).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.properties' })).toBeTruthy();
    fireEvent.keyDown(window, { key: '/', code: 'Slash', ctrlKey: true });
    expect(screen.getByText('props')).toBeTruthy();
  });

  it('窄页面收起属性栏，点开关才浮出来，正文盖遮罩，点遮罩收回', () => {
    observeWidth(700);
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
    expect(screen.queryByTestId('aside-scrim')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.properties' }));
    expect(screen.getByText('props')).toBeTruthy();
    fireEvent.click(screen.getByTestId('aside-scrim'));
    expect(screen.queryByText('props')).toBeNull();
  });

  it('页面可以调收窄的宽度和分界', () => {
    observeWidth(1240);
    render(
      <TeamPage title="t" asideWidePage={1400} asideNarrowWidth={288} aside={<div>props</div>}>
        body
      </TeamPage>,
    );
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('288px');
  });
});

describe('TeamPage 属性栏的定位（参考 Multica #9361）', () => {
  it('常驻的右栏是自己的定位上下文：里面的绝对定位内容不会逃到右栏外面撑高整页', () => {
    window.localStorage.removeItem('acc.aside');
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props').closest('aside')?.className).toContain('relative');
  });
});

describe('TeamPage 手动收起属性栏', () => {
  it('给了 asideCollapseKey 时宽窗口也有开关，收起后记在本机', () => {
    observeWidth(1400);
    localStorage.removeItem('acc.aside');
    render(<TeamPage title="t" asideCollapseKey="acc.aside" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.properties' }));
    expect(screen.queryByText('props')).toBeNull();
    expect(localStorage.getItem('acc.aside')).toBe('1');
    cleanup();
    render(<TeamPage title="t" asideCollapseKey="acc.aside" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
  });

  it('先以加载态挂上、数据到了才给 asideCollapseKey：照样按存的收起', () => {
    observeWidth(1400);
    localStorage.setItem('acc.aside', '1');
    const { rerender } = render(<TeamPage title="t">loading</TeamPage>);
    rerender(<TeamPage title="t" asideCollapseKey="acc.aside" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.properties' }).getAttribute('aria-pressed')).toBe('false');
  });
});

describe('TeamPage 属性栏红点与打开请求', () => {
  it('属性栏没打开时红点在开关上；asideOpenRequest 变了就浮出属性栏，红点消失', () => {
    observeWidth(700);
    const { rerender } = render(<TeamPage title="t" asideBadge aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByTestId('aside-badge')).toBeTruthy();
    rerender(<TeamPage title="t" asideBadge asideOpenRequest={1} aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props')).toBeTruthy();
    expect(screen.queryByTestId('aside-badge')).toBeNull();
  });

  it('宽页面手动收起后，asideOpenRequest 把它重新常驻并记住', () => {
    observeWidth(1400);
    localStorage.setItem('acc.aside', '1');
    const { rerender } = render(<TeamPage title="t" asideCollapseKey="acc.aside" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
    rerender(<TeamPage title="t" asideCollapseKey="acc.aside" asideOpenRequest={1} aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props')).toBeTruthy();
    expect(localStorage.getItem('acc.aside')).toBe('0');
  });
});

describe('TeamPage 固定区', () => {
  it('pinned 放在正文滚动区外面，正文滚动时它不动', () => {
    render(<TeamPage title="t" pinned={<nav>tabs</nav>}><p>body</p></TeamPage>);
    const scroller = document.querySelector('[data-team-page-body]')!;
    expect(scroller.contains(screen.getByText('body'))).toBe(true);
    expect(scroller.contains(screen.getByText('tabs'))).toBe(false);
  });
});

describe('TeamPage 窗口按钮让位', () => {
  it('Windows 上标题行右侧给窗口按钮让位；windowInset={false} 时不让', () => {
    observeWidth(1400);
    vi.stubGlobal('electronAPI', { platform: 'win32' });
    const { container, rerender } = render(<TeamPage title="t">body</TeamPage>);
    expect(container.querySelector('header')?.className).toContain('pr-40');
    rerender(<TeamPage title="t" windowInset={false}>body</TeamPage>);
    expect(container.querySelector('header')?.className).not.toContain('pr-40');
  });
});

describe('TeamPage 列表页头', () => {
  it('列表页显式指定页头类型，显示大标题和计数', () => {
    observeWidth(1400);
    const Icon = () => <svg data-testid="icon" />;
    render(<TeamPage headerVariant="list" title="任务" icon={Icon as never} count="共 3 条">body</TeamPage>);
    expect(screen.getByTestId('icon')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '任务' }).className).toContain('text-lg');
    expect(screen.getByText('共 3 条')).toBeTruthy();
  });
});

describe('TeamPage 页头不依赖图标', () => {
  it('列表没有图标时仍用大页头；详情即使给图标也保留紧凑页头', () => {
    const view = render(<TeamPage headerVariant="list" title="我的任务" count="共 3 条">body</TeamPage>);
    expect(screen.getByRole('heading', { name: '我的任务' }).className).toContain('text-lg');
    expect(screen.getByText('共 3 条')).toBeTruthy();
    const Icon = () => <svg />;
    view.rerender(<TeamPage headerVariant="detail" title="任务详情" icon={Icon as never}>body</TeamPage>);
    expect(screen.getByRole('heading', { name: '任务详情' }).className).toContain('text-sm');
  });
});

describe('TeamPage 拖宽属性栏', () => {
  it('给了 asideResizeKey 才有拖柄；本机记的宽度生效，但不超过页面一半；双击回到默认', () => {
    observeWidth(1400);
    localStorage.setItem('acc.asideWidth', '400');
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByTestId('aside-resize')).toBeNull();
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('320px');
    cleanup();
    render(<TeamPage title="t" asideResizeKey="acc.asideWidth" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('400px');
    fireEvent.doubleClick(screen.getByTestId('aside-resize'));
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('320px');
    cleanup();
    observeWidth(780);
    localStorage.setItem('acc.asideWidth', '400');
    render(<TeamPage title="t" asideResizeKey="acc.asideWidth" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('390px');
  });
});

describe('TeamPage 属性栏开合过渡', () => {
  // jsdom 没有 CSS：挂一条过渡时长，让外层像真环境一样「有过渡」
  const style = document.createElement('style');
  afterEach(() => {
    style.remove();
    vi.useRealTimers();
  });
  const withTransition = () => {
    style.textContent = '[data-testid=aside-dock]{transition-duration:200ms}';
    document.head.append(style);
  };
  const dock = () => screen.getByTestId('aside-dock');
  const toggle = () => fireEvent.click(screen.getByRole('button', { name: 'settings.properties' }));
  const widthEnd = (el: Element) => {
    const e = new Event('transitionend', { bubbles: true });
    Object.assign(e, { propertyName: 'width' });
    fireEvent(el, e);
  };
  const mount = () => {
    localStorage.removeItem('acc.aside');
    localStorage.removeItem('acc.asideWidth');
    return render(
      <TeamPage title="t" asideCollapseKey="acc.aside" asideResizeKey="acc.asideWidth" aside={<div>props</div>}>
        body
      </TeamPage>,
    );
  };

  it('平时外层没有宽度过渡（窗口改大小要跟手）；点开关那一下才挂上 transition-[width]，之后撤掉', () => {
    observeWidth(1400);
    vi.useFakeTimers();
    mount();
    expect(dock().className).not.toContain('transition-[width]');
    toggle();
    expect(dock().className).toContain('transition-[width]');
    // 时长走 --motion-base（减弱动效时 token 归零，不用另挂 motion-reduce）
    expect(dock().className).toContain('duration-[var(--motion-base)]');
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(dock().className).not.toContain('transition-[width]');
  });

  it('收起时宽度先落到 0、内容留着播淡出，宽度过渡结束才卸；再按展开回原宽', () => {
    observeWidth(1400);
    withTransition();
    mount();
    expect(dock().style.width).toBe('320px');
    toggle();
    expect(dock().style.width).toBe('0px');
    expect(screen.getByText('props')).toBeTruthy();
    expect(screen.queryByTestId('aside-resize')).toBeNull();
    widthEnd(dock());
    expect(screen.queryByText('props')).toBeNull();
    expect(dock().style.width).toBe('0px');
    toggle();
    expect(dock().style.width).toBe('320px');
    expect(screen.getByText('props')).toBeTruthy();
  });

  it('过渡没发 transitionend 也不会一直留着：320ms 后卸掉', () => {
    observeWidth(1400);
    withTransition();
    vi.useFakeTimers();
    mount();
    toggle();
    expect(screen.getByText('props')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.queryByText('props')).toBeNull();
  });

  it('拖动属性栏左缘时没有过渡', () => {
    observeWidth(1400);
    vi.useFakeTimers();
    mount();
    toggle();
    toggle();
    expect(dock().className).toContain('transition-[width]');
    fireEvent.pointerDown(screen.getByTestId('aside-resize'), { clientX: 1000, pointerId: 1 });
    expect(dock().className).not.toContain('transition-[width]');
  });

  it('窄页面浮层路径不受影响：开关一下就浮出 / 收回，没有外层', () => {
    observeWidth(700);
    withTransition();
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByTestId('aside-dock')).toBeNull();
    toggle();
    expect(screen.getByText('props')).toBeTruthy();
    expect(screen.queryByTestId('aside-dock')).toBeNull();
    fireEvent.click(screen.getByTestId('aside-scrim'));
    expect(screen.queryByText('props')).toBeNull();
  });
});

describe('useScrollRestore', () => {
  function Scroller({ k, ready = true }: { k: string; ready?: boolean }) {
    const [el, setEl] = useState<HTMLDivElement | null>(null);
    useScrollRestore(k, el, ready);
    return <div ref={setEl} data-testid="scroller" />;
  }

  it('离开时记下滚动位置，同一个 key 再挂上、内容就绪后滚回去；别的 key 从顶上开始', () => {
    render(<Scroller k="acc:a" />);
    const el = screen.getByTestId('scroller');
    el.scrollTop = 240;
    fireEvent.scroll(el);
    cleanup();
    render(<Scroller k="acc:b" />);
    expect(screen.getByTestId('scroller').scrollTop).toBe(0);
    cleanup();
    const { rerender } = render(<Scroller k="acc:a" ready={false} />);
    expect(screen.getByTestId('scroller').scrollTop).toBe(0);
    rerender(<Scroller k="acc:a" />);
    expect(screen.getByTestId('scroller').scrollTop).toBe(240);
  });
});
