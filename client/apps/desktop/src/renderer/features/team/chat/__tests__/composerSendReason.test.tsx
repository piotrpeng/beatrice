// @vitest-environment jsdom
// 对话输入框的发送钮禁用时说明原因（D-2071 归档只读、D-2072 附件上传中）；空输入是常态的灰，不出提示。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { upload } = vi.hoisted(() => ({ upload: vi.fn() }));

vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { upload, post: vi.fn(), get: vi.fn(), put: vi.fn(), del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ actorAvatar: () => undefined, spaceId: 's1', statuses: [], labels: [], properties: [], members: [], employees: [], squads: [], projects: [], loaded: true, me: null, refresh: () => {}, status: () => undefined, actorName: () => '' }),
}));

import { ChatComposer } from '../ChatComposer';

// Radix 悬停提示在 jsdom 里要 elementFromPoint；jsdom 没有，给个空实现
if (!document.elementFromPoint) document.elementFromPoint = () => null;

afterEach(() => {
  cleanup();
  upload.mockReset();
});

function renderComposer(props: Partial<ComponentProps<typeof ChatComposer>> = {}) {
  return render(
    <ChatComposer
      spaceId="s1"
      value="你好"
      onChange={() => {}}
      attachments={[]}
      onAttachments={() => {}}
      name="Eve"
      employees={[]}
      onPickEmployee={() => {}}
      disabled={false}
      running={false}
      sending={false}
      error={null}
      projects={[]}
      projectId={null}
      onProject={() => {}}
      onSend={() => {}}
      onStop={() => {}}
      {...props}
    />,
  );
}

const sendButton = () => screen.getByRole('button', { name: 'input.send' });

describe('ChatComposer 发送钮的禁用原因', () => {
  it('只读（归档）时禁用，悬停写出只读原因', async () => {
    renderComposer({ disabled: true, disabledText: '对话已归档，只读。取消归档后可以继续发送。', action: undefined });
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerMove(sendButton());
    expect((await screen.findByRole('tooltip', {}, { timeout: 2000 })).textContent).toBe('对话已归档，只读。取消归档后可以继续发送。');
  });

  it('附件还在上传时禁用，悬停写「附件上传完才能发送」', async () => {
    upload.mockReturnValue(new Promise(() => {}));
    renderComposer({ value: '', attachments: [] });
    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    const input = screen.getByRole('textbox', { name: 'input.label' });
    await act(async () => {
      fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'] } });
    });
    await waitFor(() => expect(upload).toHaveBeenCalled());
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerMove(sendButton());
    expect((await screen.findByRole('tooltip', {}, { timeout: 2000 })).textContent).toBe('input.sendWaitUpload');
  });

  it('输入框有字、能发送时，悬停发送钮不出提示', async () => {
    renderComposer();
    expect((sendButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.pointerMove(sendButton());
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('输入框空着（没有附件）也不出提示：空是常态的灰', async () => {
    renderComposer({ value: '' });
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerMove(sendButton());
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('ChatComposer 两批附件', () => {
  it('先后拖进两批：第一批传完、第二批还在传时仍不能发送，两批都传完才放开', async () => {
    const pending: Array<(v: unknown) => void> = [];
    upload.mockImplementation(() => new Promise((r) => pending.push(r)));
    renderComposer({ value: '看附件', attachments: [] });
    const input = screen.getByRole('textbox', { name: 'input.label' });
    for (const name of ['a.txt', 'b.txt']) {
      await act(async () => {
        fireEvent.drop(input, { dataTransfer: { files: [new File(['x'], name, { type: 'text/plain' })], types: ['Files'] } });
      });
    }
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[0]({ id: 'tblob_a', filename: 'a.txt', size_bytes: 1, content_type: 'text/plain' }));
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
    await act(async () => pending[1]({ id: 'tblob_b', filename: 'b.txt', size_bytes: 1, content_type: 'text/plain' }));
    await waitFor(() => expect((sendButton() as HTMLButtonElement).disabled).toBe(false));
  });
});
