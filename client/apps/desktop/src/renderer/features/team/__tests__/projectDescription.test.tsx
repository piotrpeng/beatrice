// @vitest-environment jsdom
// 项目描述：常驻编辑器、停笔 1.5 秒自动存；保存失败不丢字、能重试。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn(), openBlob: vi.fn(), readBlob: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: { error?: string }) => (o?.error ? `${k}|${o.error}` : k), i18n: { language: 'en' } }),
}));
vi.mock('../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

import '../comments/CommentEditor';
import { IssueCatalogProvider } from '../issues/catalog';
import { ProjectDescription } from '../projects/ProjectDescription';

/** 团队外壳会挂字典；直接渲染描述框时自己挂一份（编辑器的 @ 提及要从字典取人） */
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

async function type(text: string) {
  const el = (await screen.findByLabelText('detail.descriptionPlaceholder')) as Ed;
  act(() => {
    el.editor.commands.focus('end');
    el.editor.commands.insertContent(text);
  });
  return el;
}

beforeEach(() => {
  api.patch.mockReset();
  // 字典要拉的列表都给空数组；/team/v1/me 给一个成员
  api.get.mockImplementation(async (path: string) => (path === '/team/v1/me' ? { id: 'u1', user_id: 'u1', username: 'me', display_name: 'me' } : []));
});
afterEach(cleanup);

describe('ProjectDescription', () => {
  it('is an editor right away and saves 1.5 s after the last keystroke, staying editable', async () => {
    api.patch.mockImplementation(async (_u: string, body: { description: string }) => ({ id: 'p1', description: body.description }));
    const onSaved = vi.fn();
    render(<Desc spaceId="s1" projectId="p1" value="goal" onSaved={onSaved} />);
    const el = await type(' and more');
    expect(api.patch).not.toHaveBeenCalled();
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { description: 'goal and more' }), { timeout: 3500 });
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(el.isConnected).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps what you wrote when saving fails, shows why, and retries', async () => {
    api.patch.mockRejectedValueOnce(new Error('boom'));
    api.patch.mockImplementation(async (_u: string, body: { description: string }) => ({ id: 'p1', description: body.description }));
    const onSaved = vi.fn();
    render(<Desc spaceId="s1" projectId="p1" value="" onSaved={onSaved} />);
    const el = await type('draft text');
    const alert = await screen.findByRole('alert', {}, { timeout: 3500 });
    expect(alert.textContent).toContain('boom');
    expect(el.editor.getText()).toBe('draft text');
    fireEvent.click(screen.getByRole('button', { name: 'detail.descriptionRetry' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'p1', description: 'draft text' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('takes the new server text when nothing is unsaved, but not over unsaved typing', async () => {
    const { rerender } = render(<Desc spaceId="s1" projectId="p1" value="one" onSaved={() => {}} />);
    await screen.findByLabelText('detail.descriptionPlaceholder');
    rerender(<Desc spaceId="s1" projectId="p1" value="two" onSaved={() => {}} />);
    await waitFor(async () => expect(((await screen.findByLabelText('detail.descriptionPlaceholder')) as Ed).editor.getText()).toBe('two'));
    const el = await type('!');
    rerender(<Desc spaceId="s1" projectId="p1" value="three" onSaved={() => {}} />);
    expect(el.editor.getText()).toBe('two!');
  });
  it('typing @ opens the mention candidates under the editor', async () => {
    api.get.mockResolvedValue({ issues: [] });
    render(<Desc spaceId="s1" projectId="p1" value="" onSaved={() => {}} />);
    await type('see @');
    expect(await screen.findByRole('listbox')).toBeTruthy();
  });
});
