// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }), initReactI18next: { type: '3rdParty', init: () => {} } }));

import { PinnedList, type TeamPinItem } from '../PinnedNav';

const pin = (over: Partial<TeamPinItem>): TeamPinItem => ({ id: 'p', item_type: 'issue', item_id: 'i', title: 'T', ...over });

describe('置顶任务的未读圆点', () => {
  it('shows a dot only on pinned issues that are unread', () => {
    render(
      <MemoryRouter>
        <PinnedList
          spaceId="s1"
          pins={[pin({ id: 'a', item_id: 'a', title: 'A', unread: true }), pin({ id: 'b', item_id: 'b', title: 'B', unread: false }), pin({ id: 'c', item_id: 'c', title: 'C' })]}
          onReorder={() => {}}
          onUnpin={() => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getAllByTestId('pin-unread-dot')).toHaveLength(1);
    expect(screen.getByRole('img', { name: 'nav.unread' })).toBeTruthy();
    expect(screen.getByText('A')).toBeTruthy();
  });

  it('点未读任务时优先定位运行评论，无评论则定位运行，旧标记仍打开任务', () => {
    function Destination() {
      const { pathname, search } = useLocation();
      return <span data-testid="destination">{pathname + search}</span>;
    }
    render(
      <MemoryRouter>
        <PinnedList spaceId="s1"
          pins={[
            pin({ id: 'a', item_id: 'a', title: 'A', unread: true, unread_landing: { run_id: 'r1', comment_id: 'c1' } }),
            pin({ id: 'b', item_id: 'b', title: 'B', unread: true, unread_landing: { run_id: 'r2', comment_id: null } }),
            pin({ id: 'c', item_id: 'c', title: 'C', unread: true, unread_landing: null }),
          ]}
          onReorder={() => {}} onUnpin={() => {}} />
        <Destination />
      </MemoryRouter>,
    );
    for (const [label, path] of [
      ['A', '/team/s1/issues/a?comment=c1'], ['B', '/team/s1/issues/b?run=r2'], ['C', '/team/s1/issues/c'],
    ]) {
      fireEvent.click(screen.getByText(label));
      expect(screen.getByTestId('destination').textContent).toBe(path);
    }
  });

  it('点开后圆点随已读状态消失（列表跟着刷新，不靠整页刷新）', () => {
    const list = (unread: boolean) => (
      <MemoryRouter>
        <PinnedList spaceId="s1" pins={[pin({ id: 'a', item_id: 'a', title: 'A', unread })]} onReorder={() => {}} onUnpin={() => {}} />
      </MemoryRouter>
    );
    const view = render(list(true));
    expect(screen.getAllByTestId('pin-unread-dot')).toHaveLength(1);
    fireEvent.click(screen.getByText('A'));
    view.rerender(list(false));
    expect(screen.queryByTestId('pin-unread-dot')).toBeNull();
  });
});
