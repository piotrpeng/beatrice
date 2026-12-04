// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get, post, patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  IssueCatalogProvider: ({ children }: { children: unknown }) => children,
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [],
    loaded: true,
    refresh: () => {},
    status: () => undefined,
    actorName: () => '',
    actorAvatar: () => undefined,
  }),
}));

import { AutopilotDialog } from '../AutopilotDialog';

// 编辑器聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
  post.mockResolvedValue({});
});
afterEach(cleanup);

const typeInto = (text: string) => {
  const el = screen.getByLabelText('dialog.runbookPlaceholder') as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
  act(() => el.editor.commands.insertContent(text));
  return el;
};

function open() {
  render(
    <AutopilotDialog
      open
      onOpenChange={() => {}}
      spaceId="s1"
      data={{ employees: [], squads: [], projects: [], members: [], spaceName: 'Acme' }}
      onSaved={() => {}}
    />,
  );
}

beforeAll(async () => { await import('../../comments/CommentEditor'); });

describe('autopilot runbook editor', () => {
  it('@ opens the candidate list and picks a structured mention', async () => {
    open();
    await screen.findByLabelText('dialog.runbookPlaceholder');
    const box = typeInto('@ev');
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Eve/ }));
    await waitFor(() => expect(box.querySelector('[data-mention="employee"]')).toBeTruthy());
  });

  it('a finished task identifier turns into an issue mention', async () => {
    get.mockImplementation(async (path: string) =>
      path.startsWith('/team/v1/spaces/s1/issues?q=ACM-5') ? { issues: [{ id: 'i5', identifier: 'ACM-5' }] } : { issues: [], total: 0 },
    );
    open();
    await screen.findByLabelText('dialog.runbookPlaceholder');
    const box = typeInto('check ACM-5 ');
    await waitFor(() => expect(box.querySelector('[data-mention="issue"]')).toBeTruthy());
  });
});
