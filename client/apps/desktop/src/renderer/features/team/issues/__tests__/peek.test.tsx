// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../pages/IssueDetailPage', () => ({
  IssueDetailBody: ({ issueId, peek }: { issueId: string; peek: { leading: unknown; trailing: unknown } }) => (
    <div data-testid="peek-body">
      {issueId}
      {peek.leading as never}
      {peek.trailing as never}
    </div>
  ),
}));

import { IssuePeekHost, locateInColumns, resolveIssueClick, setIssueOpenMode, useIssuePeek, useIssuePeekClick } from '../peek';

const click = { button: 0, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false };

describe('resolveIssueClick', () => {
  it('opens the preferred target, Shift opens the other, modified clicks are left alone', () => {
    expect(resolveIssueClick(click, 'page')).toBe('page');
    expect(resolveIssueClick({ ...click, shiftKey: true }, 'page')).toBe('peek');
    expect(resolveIssueClick(click, 'peek')).toBe('peek');
    expect(resolveIssueClick({ ...click, shiftKey: true }, 'peek')).toBe('page');
    expect(resolveIssueClick({ ...click, ctrlKey: true }, 'peek')).toBeNull();
    expect(resolveIssueClick({ ...click, button: 1 }, 'page')).toBeNull();
  });
});

describe('locateInColumns', () => {
  it('steps within a column and sideways to the nearest non-empty column at the same row', () => {
    const cols = [['a', 'b', 'c'], [], ['d']];
    expect(locateInColumns(cols, 'b')).toEqual({ index: 2, total: 3, prevId: 'a', nextId: 'c', leftId: null, rightId: 'd' });
    expect(locateInColumns(cols, 'd')).toEqual({ index: 1, total: 1, prevId: null, nextId: null, leftId: 'a', rightId: null });
    expect(locateInColumns(cols, 'x')).toBeNull();
  });
});

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname}</div>;
}

function List({ ids, board = false }: { ids: string[]; board?: boolean }) {
  const peek = useIssuePeek();
  const peekClick = useIssuePeekClick(peek);
  const rows = ids.map((id) => (
    <div key={id} data-issue-id={id}>
      <button type="button" data-issue-open onClick={(e) => peekClick(id, e)}>
        open {id}
      </button>
    </div>
  ));
  return (
    <IssuePeekHost peek={peek}>
      {board ? (
        <>
          <div data-peek-column>{rows.slice(0, 2)}</div>
          <div data-peek-column>{rows.slice(2)}</div>
        </>
      ) : (
        rows
      )}
      <Where />
    </IssuePeekHost>
  );
}

function renderList(ids = ['a', 'b', 'c'], board = false) {
  return render(
    <MemoryRouter initialEntries={['/team/s1/issues']}>
      <Routes>
        <Route path="/team/:spaceId/*" element={<List ids={ids} board={board} />} />
      </Routes>
    </MemoryRouter>,
  );
}

const body = () => screen.queryByTestId('peek-body')?.firstChild?.textContent ?? null;
/** 预览的任务详情是懒加载的，等它出来 */
const peeked = (id: string | null) => waitFor(() => expect(body()).toBe(id));

beforeEach(() => setIssueOpenMode('page'));
afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** 虚拟滚动：DOM 里只有一屏，完整顺序由 data-peek-ids 发布 */
function Windowed() {
  const peek = useIssuePeek();
  const peekClick = useIssuePeekClick(peek);
  return (
    <IssuePeekHost peek={peek}>
      <div data-peek-ids="a,b,c,d,e">
        {['b', 'c'].map((id) => (
          <div key={id} data-issue-id={id}>
            <button type="button" onClick={(e) => peekClick(id, e)}>
              open {id}
            </button>
          </div>
        ))}
      </div>
    </IssuePeekHost>
  );
}

describe('IssuePeekHost', () => {
  it('reads the full order from data-peek-ids when the view only renders a window', async () => {
    render(
      <MemoryRouter initialEntries={['/team/s1/issues']}>
        <Routes>
          <Route path="/team/:spaceId/*" element={<Windowed />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('open b'), { shiftKey: true });
    await screen.findByText('2 / 5');
    fireEvent.keyDown(document, { key: 'j' });
    await peeked('c');
    await screen.findByText('3 / 5');
  });

  it('Shift+click peeks, J/K and arrows step, Esc closes; a plain click is left to the page', async () => {
    renderList();
    expect(fireEvent.click(screen.getByText('open a'))).toBe(true); // 普通点击没被拦（调用方进详情页）
    expect(body()).toBeNull();
    fireEvent.click(screen.getByText('open b'), { shiftKey: true });
    await peeked('b');
    await screen.findByText('2 / 3');
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    await peeked('c');
    fireEvent.keyDown(document, { key: 'k' });
    await peeked('b');
    fireEvent.click(screen.getByRole('button', { name: 'peek.previous' }));
    await peeked('a');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(body()).toBeNull();
  });

  it('Shift+click on the peeked issue closes it again', async () => {
    renderList();
    fireEvent.click(screen.getByText('open a'), { shiftKey: true });
    fireEvent.click(screen.getByText('open a'), { shiftKey: true });
    expect(body()).toBeNull();
  });

  it('Space toggles the issue under the pointer, but not while typing', async () => {
    renderList();
    fireEvent.pointerOver(screen.getByText('open c').parentElement!);
    fireEvent.keyDown(document.body, { key: ' ' });
    await peeked('c');
    fireEvent.keyDown(document.body, { key: ' ' });
    expect(body()).toBeNull();
    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: ' ' });
    expect(body()).toBeNull();
    input.remove();
  });

  it('steps sideways across board columns', async () => {
    renderList(['a', 'b', 'c', 'd'], true);
    fireEvent.click(screen.getByText('open b'), { shiftKey: true });
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    await peeked('d');
    fireEvent.keyDown(document, { key: 'h' });
    await peeked('b');
  });

  it('the panel full-page button opens the issue page', async () => {
    renderList();
    fireEvent.click(screen.getByText('open b'), { shiftKey: true });
    await peeked('b');
    fireEvent.click(screen.getByRole('button', { name: 'peek.openFullPage' }));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/b');
  });

  it('with the peek preference a plain click peeks and Shift+click opens the page', async () => {
    act(() => setIssueOpenMode('peek'));
    renderList();
    fireEvent.click(screen.getByText('open a'));
    await peeked('a');
    fireEvent.click(screen.getByText('open b'), { shiftKey: true });
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/b');
  });
});

describe('IssuePeekHost reserves room for the panel', () => {
  const originalRO = globalThis.ResizeObserver;
  const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get');

  afterEach(() => {
    globalThis.ResizeObserver = originalRO;
    clientWidth.mockReset();
  });

  function withHostWidth(width: number) {
    clientWidth.mockReturnValue(width);
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }

  it('sets the reserve variable to the panel width when the host is wide enough, and not before a peek is open', async () => {
    withHostWidth(1200);
    renderList();
    const root = screen.getByText('open a').closest('[class*="relative"]') as HTMLElement;
    expect(root.style.getPropertyValue('--issue-peek-reserve')).toBe('');
    fireEvent.click(screen.getByText('open a'), { shiftKey: true });
    await peeked('a');
    expect(root.style.getPropertyValue('--issue-peek-reserve')).toBe('536px');
    expect(root.hasAttribute('data-peek-reserve')).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(root.style.getPropertyValue('--issue-peek-reserve')).toBe(''));
  });

  it('keeps the panel floating over the view when the host is too narrow', async () => {
    withHostWidth(800);
    renderList();
    const root = screen.getByText('open a').closest('[class*="relative"]') as HTMLElement;
    fireEvent.click(screen.getByText('open a'), { shiftKey: true });
    await peeked('a');
    expect(root.style.getPropertyValue('--issue-peek-reserve')).toBe('');
    expect(root.hasAttribute('data-peek-reserve')).toBe(false);
  });
});

describe('IssuePeekHost scrolls a covered board card clear of the panel', () => {
  function Board() {
    const peek = useIssuePeek();
    const peekClick = useIssuePeekClick(peek);
    return (
      <IssuePeekHost peek={peek}>
        <div data-board-scroller>
          <div data-peek-column>
            <div data-issue-id="a">
              <button type="button" onClick={(e) => peekClick('a', e)}>
                open a
              </button>
            </div>
          </div>
        </div>
      </IssuePeekHost>
    );
  }

  afterEach(() => vi.restoreAllMocks());

  it('measures the panel by its settled offsetLeft, not its rect mid slide-in, and leaves 16px', async () => {
    // 面板落定在 x=1000，滑入动画此刻把它往右推了 16px（rect 是 1016）；卡片右边缘在 1000，正被面板盖住
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const left = this.matches('[data-issue-peek]') ? 1016 : 0;
      const right = this.matches('[data-issue-id]') ? 1000 : 0;
      return { left, right, top: 0, bottom: 0, width: 0, height: 0, x: left, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      return this.matches('[data-issue-peek]') ? 1000 : 0;
    });
    const scrollBy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollBy', { configurable: true, value: scrollBy });
    try {
      render(
        <MemoryRouter initialEntries={['/team/s1/issues']}>
          <Routes>
            <Route path="/team/:spaceId/*" element={<Board />} />
          </Routes>
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByText('open a'), { shiftKey: true });
      await peeked('a');
      await waitFor(() => expect(scrollBy).toHaveBeenCalledWith({ left: 16, behavior: 'smooth' }));
    } finally {
      delete (HTMLElement.prototype as { scrollBy?: unknown }).scrollBy;
    }
  });
});

describe('IssuePeekHost 进退场', () => {
  // jsdom 没有 CSS：挂一条退场动画，让面板像真环境一样先进入 closed 态
  const style = document.createElement('style');
  beforeEach(() => {
    style.textContent = '.team-slide-right[data-state=closed]{animation-name:x}';
    document.head.append(style);
  });
  afterEach(() => style.remove());

  const panel = () => document.querySelector<HTMLElement>('[data-issue-peek]');
  const highlight = () => [...document.querySelectorAll('style')].some((s) => s.textContent?.includes('data-issue-id='));

  it('Esc 后面板先进入 closed 态（高亮已撤），animationend 才卸载', async () => {
    renderList();
    fireEvent.click(screen.getByText('open a'), { shiftKey: true });
    await peeked('a');
    expect(panel()?.dataset.state).toBe('open');
    expect(panel()?.className).toContain('team-slide-right');
    expect(highlight()).toBe(true);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(panel()?.dataset.state).toBe('closed');
    expect(body()).toBe('a'); // 退场期间还是原来那条
    expect(highlight()).toBe(false);
    fireEvent(panel()!, new Event('webkitAnimationEnd', { bubbles: true }));
    expect(panel()).toBeNull();
  });

  it('退场期间面板不再接按键：J/K 不换任务；再开另一条就回到 open 态', async () => {
    renderList();
    fireEvent.click(screen.getByText('open a'), { shiftKey: true });
    await peeked('a');
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.keyDown(document, { key: 'j' });
    expect(body()).toBe('a');
    expect(panel()?.dataset.state).toBe('closed');
    fireEvent.click(screen.getByText('open b'), { shiftKey: true });
    await peeked('b');
    expect(panel()?.dataset.state).toBe('open');
  });
});
