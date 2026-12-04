// @vitest-environment jsdom
// 项目描述常驻编辑器（对应桌面 D-1411）：没有「编辑 / 保存」等按钮；服务端存的 Markdown 标题重新进入还是标题，停笔后保存的仍是 Markdown 原文。
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn(), openBlob: vi.fn(), readBlob: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: { error?: string }) => (o?.error ? `${k}|${o.error}` : k), i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

import '../../comments/CommentEditor';
import { IssueCatalogProvider } from '../../issues/catalog';
import { ProjectDescription } from '../ProjectDescription';

function Desc(props: ComponentProps<typeof ProjectDescription>) {
  return (
    <IssueCatalogProvider spaceId="s1">
      <ProjectDescription {...props} />
    </IssueCatalogProvider>
  );
}

type Ed = HTMLElement & { editor: { commands: { insertContent: (t: string) => void; focus: (at: string) => void }; getText: () => string } };

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
}

beforeEach(() => {
  api.patch.mockReset();
  api.get.mockImplementation(async (path: string) => (path === '/team/v1/me' ? { id: 'u1', user_id: 'u1', username: 'me', display_name: 'me' } : []));
});
afterEach(cleanup);

describe('project description is always an editor', () => {
  it('没有「编辑 / 保存 / 取消 / 编辑描述」按钮，编辑器一出来就能打字', async () => {
    render(<Desc spaceId="s1" projectId="p1" value="" onSaved={() => {}} />);
    const box = await screen.findByLabelText('detail.descriptionPlaceholder');
    expect(box.getAttribute('role')).toBe('textbox');
    for (const name of ['编辑', '保存', '取消', '编辑描述', 'detail.edit', 'detail.save', 'detail.cancel']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('服务端存的 Markdown 标题重新进入还是标题；停笔后保存的仍是 `## 标题` 原文', async () => {
    api.patch.mockImplementation(async (_u: string, body: { description: string }) => ({ id: 'p1', description: body.description }));
    const onSaved = vi.fn();
    render(<Desc spaceId="s1" projectId="p1" value={'## 目标\n\n- 旧约定'} onSaved={onSaved} />);
    const box = (await screen.findByLabelText('detail.descriptionPlaceholder')) as Ed;
    expect(box.querySelector('h2')?.textContent).toBe('目标');
    act(() => {
      box.editor.commands.focus('end');
      box.editor.commands.insertContent(' 新的');
    });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { description: expect.stringMatching(/^## 目标\n/) }), { timeout: 3500 });
    expect(api.patch.mock.calls[0][1].description).toContain('- 旧约定 新的');
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });
});
