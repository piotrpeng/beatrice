// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, upload, toastSuccess } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), upload: vi.fn(), toastSuccess: vi.fn() }));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (orig) => ({ ...((await orig()) as object), useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, upload, patch: vi.fn() } }));
vi.mock('@/lib/toast', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirmThree: vi.fn() }) }));
vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u1', username: 'alice', display_name: 'Alice' }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined,
    spaceId: 's1',
    statuses: [],
    labels: [{ id: 'l1', name: 'bug', color: '#f00' }],
    properties: [],
    members: [],
    employees: [
      { id: 'e0', name: 'Locked', avatar: '', owner_id: 'u2', archived_at: null, can_invoke: false },
      { id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true },
    ],
    squads: [],
    projects: [],
    loaded: true,
    refresh: () => {},
    status: () => undefined,
    actorName: (_t: string, id: string) => ({ e0: 'Locked', e1: 'Eve' })[id] ?? '',
  }),
}));

import { CreateIssueDialog } from '../CreateIssueDialog';
import { resetCreateFieldsForTest } from '../createFields';
import { issueDrafts } from '../draftStore';

// 编辑器聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  upload.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
  post.mockResolvedValue({ id: 'i9', identifier: 'ACM-9' });
  localStorage.clear();
  resetCreateFieldsForTest();
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});
afterEach(cleanup);

type Ed = HTMLElement & { editor: { getJSON: () => unknown } };
const json = (el: Element) => JSON.stringify((el as unknown as Ed).editor.getJSON());
const paste = (target: Element, files: File[]) => {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
};
const pickFile = (file: File) => fireEvent.change(screen.getByLabelText('attachment.add', { selector: 'input' }), { target: { files: [file] } });
const submit = () => screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;

describe('new issue dialog: closing and reopening restores the draft', () => {
  it('paperclip files and a pasted image are still there after reopening; creating sends two plain attachments and one inline', async () => {
    upload.mockResolvedValueOnce({ id: 'd1', filename: 'keep-clip.txt', size_bytes: 1, content_type: 'text/plain' });
    upload.mockResolvedValueOnce({ id: 'd2', filename: 'keep.png', size_bytes: 1, content_type: 'image/png' });
    const first = render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'T' } });
    const ed = (await screen.findByLabelText('create.descriptionPlaceholder')) as Ed;
    pickFile(new File(['x'], 'keep-clip.txt', { type: 'text/plain' }));
    await waitFor(() => expect(document.querySelector('[data-attachment-chip="keep-clip.txt"]')).toBeTruthy());
    paste(ed, [new File(['x'], 'keep.png', { type: 'image/png' })]);
    await waitFor(() => expect(json(ed)).toContain('attachment://d2'));
    await waitFor(() => expect(submit().disabled).toBe(false));
    first.unmount();

    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    const back = (await screen.findByLabelText('create.descriptionPlaceholder')) as Ed;
    await waitFor(() => expect(json(back)).toContain('attachment://d2'));
    expect(document.querySelector('[data-attachment-chip="keep-clip.txt"]')).toBeTruthy();
    expect(document.querySelector('[data-attachment-chip="keep.png"]')).toBeNull();
    expect(document.querySelectorAll('[data-file-card]')).toHaveLength(0);
    fireEvent.click(submit());
    await waitFor(() => expect(post).toHaveBeenCalled());
    const [, body] = post.mock.calls[0];
    expect(body.attachment_ids).toEqual(['d1']);
    expect(body.inline_attachment_ids).toEqual(['d2']);
    expect(body.description).toContain('![keep.png](attachment://d2)');
  });
});

it('keeps the next draft if the title changes while the prior task is being created', async () => {
  issueDrafts.delete('s1');
  let resolve!: (issue: object) => void;
  post.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const close = vi.fn();
  render(<CreateIssueDialog spaceId="s1" open onOpenChange={close} />);
  fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'First task' } });
  fireEvent.click(submit());
  await waitFor(() => expect(post).toHaveBeenCalled());
  fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Next task' } });
  await act(async () => resolve({ id: 'new', identifier: 'S-1' }));
  expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe('Next task');
  expect(issueDrafts.get('s1')?.manual?.title).toBe('Next task');
  expect(close).not.toHaveBeenCalled();
  issueDrafts.delete('s1');
});
