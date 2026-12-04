// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, me } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn(), openBlob: vi.fn(), readBlob: vi.fn() },
  me: { current: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' } as Record<string, string> },
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('../../comments/AnnotatableDescription', () => ({
  AnnotatableDescription: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ me: me.current, actorName: () => 'Alice' }),
}));

import { TeamApiError } from '../../api';
// 描述编辑器是懒加载的，先载好免得第一条用例等它
import '../../comments/CommentEditor';
import { canDeleteAttachment, AttachmentCards } from '../attachments';
import { IssueDescription } from '../detail/IssueDescription';
import { revisionConflictRows, saveTextField } from '../detail/RevisionConflict';
import type { TeamAttachment, TeamIssue, TeamMember } from '../types';

const ISSUE = { id: 'i1', identifier: 'T-1', space_id: 's1', title: 'T', description: 'first', revision: 3, attachments: [], reactions: [] } as unknown as TeamIssue;
const conflictError = () => new TeamApiError('x', 'team_issue_revision_conflict', 409);

function att(over: Partial<TeamAttachment> = {}): TeamAttachment {
  return {
    id: 'a1', blob_id: 'b1', issue_id: 'i1', comment_id: null, filename: 'spec.pdf', content_type: 'application/pdf',
    size_bytes: 2048, uploader_type: 'member', uploader_id: 'u1', created_at: '2026-10-27T00:00:00Z', ...over,
  };
}

/** 往描述编辑器（Tiptap）末尾打字 */
async function typeDescription(text: string) {
  const el = (await screen.findByLabelText('create.descriptionPlaceholder')) as HTMLElement & {
    editor: { commands: { insertContent: (t: string) => void; focus: (at: string) => void } };
  };
  act(() => {
    el.editor.commands.focus('end');
    el.editor.commands.insertContent(text);
  });
}

// 编辑器自动聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  me.current = { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' };
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});
afterEach(cleanup);
describe('embedded image in the description', () => {
  const props = () => ({ onIssue: vi.fn(), onReload: vi.fn(), onError: vi.fn() });

  it('deleting it from the body and undoing keeps it out of the list below; the record stays and nothing is deleted', async () => {
    const embedded = att({ id: 'a4', blob_id: 'b4', filename: 'paste.png', content_type: 'image/png', embedded: true });
    const withImg = { ...ISSUE, description: 'first![paste.png](attachment://b4)', attachments: [embedded] } as TeamIssue;
    const { rerender } = render(<IssueDescription issue={withImg} {...props()} />);
    await screen.findByLabelText('create.descriptionPlaceholder');
    expect(screen.queryByText('paste.png', { selector: 'span.truncate' })).toBeNull();
    // 正文里删掉图：下面的附件列表里不冒出来
    rerender(<IssueDescription issue={{ ...ISSUE, revision: 5, description: 'first', attachments: [embedded] } as TeamIssue} {...props()} />);
    expect(screen.queryByText('paste.png', { selector: 'span.truncate' })).toBeNull();
    // 撤销：图回到正文，列表仍然没有
    rerender(<IssueDescription issue={{ ...withImg, revision: 6 } as TeamIssue} {...props()} />);
    expect(screen.queryByText('paste.png', { selector: 'span.truncate' })).toBeNull();
    expect(api.del).not.toHaveBeenCalled();
  });
});
