// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { GuestSpace } from '../GuestSpace';
import { teamQueryClient } from '../../query/client';
import type { TeamSpace, TeamSpacesState } from '../../useTeamSpaces';

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('../../api', () => ({ teamApi: api, qs: () => '', decodeTeamError: (error: Error) => error }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'guest' }) }));
vi.mock('../../ModeSwitcher', () => ({ ModeSwitcher: () => null }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

afterEach(() => {
  cleanup();
  teamQueryClient.clear();
  vi.clearAllMocks();
});

it('shows guest controls and edits only the guest’s own comment', async () => {
  api.get.mockImplementation(async (path: string) => path.endsWith('/issues/i1') ? {
    id: 'i1', title: 'Shared task', identifier: 'S-1', description: '', subscribed: true, active_employee: null,
    can_undo_unsubscribe: false, mention_candidates: [{id: 'member', name: 'Alice'}],
    comments: [
      { id: 'mine', author: 'Guest', content: 'My draft', mine: true, revision: 4, reactions: [], attachments: [] },
      { id: 'theirs', author: 'Alice', content: 'Other comment', mine: false, revision: 2, reactions: [], attachments: [] },
    ],
  } : []);
  api.patch.mockResolvedValue({});
  render(<MemoryRouter initialEntries={['/team/s1/issues/i1']}>
    <GuestSpace space={{ id: 's1', name: 'Shared' } as TeamSpace} spaces={{} as TeamSpacesState} />
  </MemoryRouter>);
  expect(await screen.findByText('Other comment')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'guest.edit' })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'guest.react' })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'guest.edit' }));
  const editor = screen.getByRole('textbox', { name: 'guest.edit' }) as HTMLTextAreaElement;
  expect(editor.value).toBe('My draft');
  fireEvent.change(screen.getByRole('combobox', { name: 'guest.mention' }), { target: { value: 'member' } });
  fireEvent.click(screen.getByRole('button', { name: 'guest.save' }));
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1/guest/issues/i1/comments/mine', {
    content: 'My draft [@Alice](mention://member/member) ', expected_revision: 4,
  }));
});
