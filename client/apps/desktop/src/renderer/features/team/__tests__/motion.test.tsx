// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import {
  NavigationProgress,
  ShimmerText,
  usePresence,
  useReportNavigating,
} from '../components/motion';

afterEach(cleanup);

function Panel({ id }: { id: string | null }) {
  const p = usePresence(id);
  return p.value ? (
    <aside
      ref={p.ref}
      data-testid="panel"
      data-state={p.state}
      onAnimationEnd={p.onAnimationEnd}
      className="team-slide-right"
    >
      {p.value}
    </aside>
  ) : null;
}

it('usePresence：关掉后留着上一个值播退场，animationend 才卸载', () => {
  const style = document.createElement('style');
  style.textContent = '.team-slide-right[data-state=closed]{animation-name:x}';
  document.head.append(style);
  try {
    const { rerender } = render(<Panel id="a" />);
    expect(screen.getByTestId('panel').dataset.state).toBe('open');
    rerender(<Panel id={null} />);
    const panel = screen.getByTestId('panel');
    expect(panel.dataset.state).toBe('closed');
    expect(panel.textContent).toBe('a');
    // jsdom 没有 AnimationEvent，React 改听带前缀的事件名
    fireEvent(panel, new Event('webkitAnimationEnd', { bubbles: true }));
    expect(screen.queryByTestId('panel')).toBeNull();
  } finally {
    style.remove();
  }
});

it('usePresence：没有退场动画就当场卸载；换值直接换', () => {
  const { rerender } = render(<Panel id="a" />);
  rerender(<Panel id="b" />);
  expect(screen.getByTestId('panel').textContent).toBe('b');
  rerender(<Panel id={null} />);
  expect(screen.queryByTestId('panel')).toBeNull();
});

function Reporter({ busy }: { busy: boolean }) {
  useReportNavigating(busy);
  return null;
}

it('进度条：有人报告切换时亮，报告结束熄灭', () => {
  const { container, rerender } = render(
    <>
      <NavigationProgress />
      <Reporter busy={false} />
    </>,
  );
  const bar = () => container.querySelector<HTMLElement>('[data-team-nav-progress]')!;
  expect(bar().dataset.teamNavProgress).toBe('off');
  rerender(
    <>
      <NavigationProgress />
      <Reporter busy />
    </>,
  );
  expect(bar().dataset.teamNavProgress).toBe('on');
  expect(bar().querySelector('.team-nav-progress-sweep')).not.toBeNull();
  act(() =>
    rerender(
      <>
        <NavigationProgress />
        <Reporter busy={false} />
      </>,
    ),
  );
  expect(bar().dataset.teamNavProgress).toBe('off');
});

it('ShimmerText：活动时多一层只给眼睛看的高光，不活动时就是普通文字', () => {
  const { container, rerender } = render(<ShimmerText>工作中</ShimmerText>);
  expect(container.querySelector('.shimmer-text-window')?.getAttribute('aria-hidden')).toBe('true');
  rerender(<ShimmerText active={false}>工作中</ShimmerText>);
  expect(container.querySelector('.shimmer-text-window')).toBeNull();
  expect(container.textContent).toBe('工作中');
});
