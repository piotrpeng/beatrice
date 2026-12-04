// @vitest-environment jsdom
// 新建任务弹窗描述里粘贴的图当场显示（上传中是占位、传完换成图）；创建后打开详情，描述里的图还在。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, upload } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), upload: vi.fn() }));

vi.mock('react-router-dom', async (orig) => ({ ...((await orig()) as object), useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, upload, patch: vi.fn() } }));
vi.mock('../../blobCache', async (orig) => ({
  ...((await orig()) as object),
  loadBlob: () => Promise.resolve(new Blob(['png'], { type: 'image/png' })),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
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
    labels: [],
    properties: [],
    members: [],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: () => '',
  }),
}));

import { CreateIssueDialog } from '../CreateIssueDialog';
import { resetCreateFieldsForTest } from '../createFields';
import { IssueDescription } from '../detail/IssueDescription';
import type { TeamAttachment, TeamIssue } from '../types';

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
  localStorage.clear();
  resetCreateFieldsForTest();
  URL.createObjectURL = vi.fn(() => 'blob:pasted');
  URL.revokeObjectURL = vi.fn();
});
afterEach(cleanup);

type Ed = HTMLElement & { editor: { getJSON: () => unknown } };
const paste = (target: Element, files: File[]) => {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
};

describe('new task dialog: a pasted image in the description', () => {
  it('shows the image right after pasting, keeps it after the upload finishes, and the created task still shows it in its detail', async () => {
    let finish: (b: unknown) => void = () => {};
    upload.mockReturnValue(new Promise((r) => (finish = r)));
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'T' } });
    const ed = (await screen.findByLabelText('create.descriptionPlaceholder')) as Ed;
    paste(ed, [new File(['x'], 'acc-dialog.png', { type: 'image/png' })]);

    // 上传还没完，图已经在描述里看得见
    await waitFor(() => expect(ed.querySelector('img')).not.toBeNull());

    await act(async () => finish({ id: 'b1', filename: 'acc-dialog.png', size_bytes: 1, content_type: 'image/png' }));
    await waitFor(() => expect(ed.querySelector('img')?.getAttribute('src')).toBe('blob:pasted'));

    // 创建后的详情页：描述里的图还在（附件 embedded 标记见 createUploadGate.test.tsx）
    const created: TeamIssue = {
      id: 'i9', identifier: 'ACM-9', space_id: 's1', title: 'T', revision: 1, reactions: [],
      description: '弹窗里看图 ![acc-dialog.png](attachment://b1)',
      attachments: [{ id: 'a1', blob_id: 'b1', filename: 'acc-dialog.png', content_type: 'image/png', embedded: true } as unknown as TeamAttachment],
    } as unknown as TeamIssue;
    cleanup();
    render(<IssueDescription issue={created} onIssue={vi.fn()} onReload={vi.fn()} onError={vi.fn()} />);
    const detail = (await screen.findByLabelText('create.descriptionPlaceholder')) as Ed;
    await waitFor(() => expect(detail.querySelector('img')?.getAttribute('src')).toBe('blob:pasted'));
    expect(screen.queryByText('acc-dialog.png', { selector: 'span.truncate' })).toBeNull();
  });
});
