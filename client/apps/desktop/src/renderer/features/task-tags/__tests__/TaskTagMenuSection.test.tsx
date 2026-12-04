// @vitest-environment jsdom
// Modified by the Kwork project.
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskTag, TaskTagRequest } from '@cindy/maker-shared/task-tags';
import translations from '@/i18n/locales/zh-CN/common.json';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { TaskTagEditor, TaskTagMenuSection } from '../TaskTagMenuSection';
import { TaskTagDots } from '../TaskTagDots';
import { resetTaskTagCatalogCache } from '../taskTagEvents';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      const value = key
        .split('.')
        .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], translations);
      return String(value ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  }),
}));

const tag = (id: string, name: string, sortOrder: number): TaskTag => ({
  id,
  name,
  nameCustomized: true,
  color: 'green',
  favoriteOrder: null,
  sortOrder,
  revision: 1,
});

let catalog: TaskTag[];
let execute: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetTaskTagCatalogCache();
  catalog = [tag('t1', 'acc-tag', 0)];
  execute = vi.fn(async (request: TaskTagRequest) => {
    if (request.action === 'create') {
      catalog = [...catalog, tag('t2', request.name, 1)];
    }
    if (request.action === 'previewDelete') {
      return { tags: catalog, sessions: [], deletion: { tagId: request.tagId, revision: 1, count: 0 } };
    }
    if (request.action === 'delete') catalog = catalog.filter((t) => t.id !== request.tagId);
    return { tags: catalog, sessions: [] };
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'win32', localDb: { taskTags: { execute } } },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

describe('TaskTagMenuSection', () => {
  it('renders a 标签 group with aria-pressed toggles that attach / detach on the current task', async () => {
    const onOpenEditor = vi.fn();
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger />
        <DropdownMenuContent>
          <TaskTagMenuSection sessionId="s1" sessionTags={[]} onOpenEditor={onOpenEditor} />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const group = await screen.findByRole('group', { name: '标签' });
    const button = within(group).getByRole('button', { name: 'acc-tag' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(button);
    await waitFor(() =>
      expect(execute).toHaveBeenCalledWith({ action: 'attach', tagIds: ['t1'], sessionIds: ['s1'] }),
    );
    fireEvent.click(within(group).getByRole('button', { name: '更多标签' }));
    expect(onOpenEditor).toHaveBeenCalled();
  });

  it('shows at most 7 tag dots, names the hovered one, and leaves the rest to 更多标签', async () => {
    catalog = Array.from({ length: 12 }, (_, i) => tag(`t${i}`, `acc-tag-${i}`, i));
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger />
        <DropdownMenuContent>
          <TaskTagMenuSection sessionId="s1" sessionTags={[]} onOpenEditor={vi.fn()} />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const group = await screen.findByRole('group', { name: '标签' });
    await waitFor(() => expect(within(group).getAllByRole('button')).toHaveLength(8));
    expect(within(group).queryByRole('button', { name: 'acc-tag-7' })).toBeNull();
    fireEvent.pointerEnter(within(group).getByRole('button', { name: 'acc-tag-0' }));
    expect(screen.getByText('添加“acc-tag-0”')).not.toBeNull();
    expect(within(group).getByRole('button', { name: '更多标签' })).not.toBeNull();
  });

  it('marks attached tags pressed and detaches on click', async () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger />
        <DropdownMenuContent>
          <TaskTagMenuSection sessionId="s1" sessionTags={[catalog[0]]} onOpenEditor={vi.fn()} />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const button = await screen.findByRole('button', { name: 'acc-tag' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button);
    await waitFor(() =>
      expect(execute).toHaveBeenCalledWith({ action: 'detach', tagIds: ['t1'], sessionIds: ['s1'] }),
    );
  });
});

describe('TaskTagEditor', () => {
  it('creates a tag and attaches it to the task the editor was opened from', async () => {
    const onDone = vi.fn();
    render(
      <ConfirmDialogProvider>
        <TaskTagEditor autoAttachSessionId="s1" onDone={onDone} />
      </ConfirmDialogProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '添加标签' }));
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'acc-new' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '创建' }));
    });
    await waitFor(() =>
      expect(execute).toHaveBeenCalledWith({ action: 'attach', tagIds: ['t2'], sessionIds: ['s1'] }),
    );
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(onDone).toHaveBeenCalled();
  });

  it('deletes a tag from its edit row after confirmation', async () => {
    render(
      <ConfirmDialogProvider>
        <TaskTagEditor onDone={vi.fn()} />
      </ConfirmDialogProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '编辑“acc-tag”' }));
    fireEvent.click(screen.getByRole('button', { name: '删除标签' }));
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '删除标签' }));
    });
    await waitFor(() =>
      expect(execute).toHaveBeenCalledWith({
        action: 'delete',
        tagId: 't1',
        revision: 1,
        expectedCount: 0,
      }),
    );
  });
});

describe('TaskTagDots', () => {
  it('labels each dot with the tag name', () => {
    render(<TaskTagDots tags={[tag('t1', 'acc-tag', 0)]} />);
    expect(screen.getByRole('img', { name: 'acc-tag' })).not.toBeNull();
  });
});
