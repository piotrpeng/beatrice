// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';
import { COMPUTER_CONTROL_SETTINGS_LINK } from '@cindy/maker-shared/desktop-settings-links';
import { Tooltip } from '@/components/ui/tooltip';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';

function Destination() {
  const route = useLocation();
  return <output>{route.pathname + route.search}</output>;
}

afterEach(cleanup);

function mount(allowPrivilegedLinks: boolean) {
  render(
    <MemoryRouter initialEntries={['/cc-agent/draft']}>
      <Tooltip.Provider>
        <MarkdownRenderer
          workingDir=""
          allowPrivilegedLinks={allowPrivilegedLinks}
          content={`[Open computer settings](${COMPUTER_CONTROL_SETTINGS_LINK})\n\n` +
            `[Invalid settings command](${COMPUTER_CONTROL_SETTINGS_LINK}?allow=true)`}
        />
        <Destination />
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

it('opens only the exact approved settings section on a user click', () => {
  mount(true);
  expect(screen.queryByRole('button', { name: 'Invalid settings command' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open computer settings' }));
  expect(screen.getByRole('status').textContent)
    .toBe('/settings?tab=computer-use&section=settings.computerUse.directControl.title');
});

it('shows the text without a settings action in untrusted content', () => {
  mount(false);
  expect(screen.getByText('Open computer settings')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Open computer settings' })).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('/cc-agent/draft');
});
