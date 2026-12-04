// @vitest-environment jsdom
// 任务预览面板的开合状态：Esc 后先是 closed 态（还在页面上），animationend 才卸载。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../pages/IssueDetailPage', () => ({
  IssueDetailBody: ({ issueId }: { issueId: string }) => <div data-testid="peek-body">{issueId}</div>,
}));

import { IssuePeekHost, useIssuePeek, useIssuePeekClick } from '../peek';

const style = document.createElement('style');
beforeEach(() => {
  style.textContent = '.team-slide-right[data-state=closed]{animation-name:x}';
  document.head.append(style);
});
afterEach(() => {
  cleanup();
  style.remove();
});

function List() {
  const peek = useIssuePeek();
  const peekClick = useIssuePeekClick(peek);
  return (
    <IssuePeekHost peek={peek}>
      {['a', 'b'].map((id) => (
        <div key={id} data-issue-id={id}>
          <button type="button" onClick={(e) => peekClick(id, e)}>
            open {id}
          </button>
        </div>
      ))}
    </IssuePeekHost>
  );
}

const panel = () => document.querySelector('[data-issue-peek]');

describe('任务预览面板的退场', () => {
  it('Esc 后面板先停在 closed 态、还挂在页面上，动画结束才卸载', async () => {
    render(
      <MemoryRouter initialEntries={['/team/s1/issues']}>
        <Routes>
          <Route path="/team/:spaceId/*" element={<List />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('open b'), { shiftKey: true });
    await waitFor(() => expect(screen.getByTestId('peek-body').textContent).toBe('b'));
    expect(panel()?.getAttribute('data-state')).toBe('open');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(panel()?.getAttribute('data-state')).toBe('closed');
    expect(screen.getByTestId('peek-body').textContent).toBe('b');

    fireEvent(panel()!, new Event('webkitAnimationEnd', { bubbles: true }));
    expect(panel()).toBeNull();
    expect(screen.queryByTestId('peek-body')).toBeNull();
  });
});
