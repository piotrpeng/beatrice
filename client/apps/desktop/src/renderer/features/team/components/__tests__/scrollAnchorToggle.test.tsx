// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it } from 'vitest';

import { SidebarSectionHeader } from '../../issues/detail/SidebarSectionHeader';

it('holds the clicked title when collapsing near the end of a scrollable sidebar', () => {
  function Sidebar() {
    const [open, setOpen] = useState(true);
    return (
      <aside data-testid="scrolling-sidebar" style={{ overflowY: 'auto', paddingBottom: '12px' }}>
        <SidebarSectionHeader title="Recent activity" open={open} onToggle={() => setOpen(!open)} />
        {open && <div>Activity entries</div>}
      </aside>
    );
  }

  render(<Sidebar />);
  const scroller = screen.getByTestId('scrolling-sidebar');
  const header = screen.getByRole('button', { name: 'Recent activity' });
  let scrollTop = 200;
  Object.defineProperties(scroller, {
    clientHeight: { value: 300 },
    scrollHeight: { get: () => (header.getAttribute('aria-expanded') === 'true' ? 620 : 368) + parseFloat(scroller.style.paddingBottom) },
    scrollTop: {
      get: () => Math.min(scrollTop, scroller.scrollHeight - scroller.clientHeight),
      set: (value: number) => { scrollTop = Math.min(value, scroller.scrollHeight - scroller.clientHeight); },
    },
  });
  header.getBoundingClientRect = () => new DOMRect(0, 260 - scroller.scrollTop, 280, 36);

  fireEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('false');
  expect(header.getBoundingClientRect().top).toBe(60);
  expect(scroller.style.paddingBottom).toBe('132px');

  scroller.scrollTop = 79;
  fireEvent.scroll(scroller);
  expect(scroller.style.paddingBottom).toBe('12px');
  expect(scroller.scrollTop).toBe(79);

  fireEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  expect(header.getBoundingClientRect().top).toBe(181);
});
