// @vitest-environment jsdom
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../../api', async (orig) => {
  const m = await orig<typeof import('../../api')>();
  return { ...m, teamApi: { ...m.teamApi, get: vi.fn(async (path: string) => {
    if (path === '/team/v1/blobs/tblob_check/metadata') {
      return { blob_id: 'tblob_check', filename: '验收清单.txt', content_type: 'text/plain', size_bytes: 12 };
    }
    return [];
  }) } };
});
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, o?: Record<string, string>) => (o?.identifier ? `${key}:${o.identifier}` : key), i18n: { language: 'en' } }),
}));

import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';

import { PreviewSequenceProvider } from '../../issues/attachments';
import { IssueCatalogProvider } from '../../issues/catalog';
import { TeamMarkdown } from '../../issues/mentions';
import { CommentEditor, markdownToDoc, TeamMention } from '../CommentEditor';
import { RICH_EXTENSIONS, richToMarkdown } from '../richMarkdown';
import { shortcutLabel, subIssueTitle } from '../RichBubbleMenu';

const schema = getSchema([Document, Paragraph, Text, HardBreak, TeamMention, ComposerListItem, ComposerBulletList, ComposerOrderedList, ...RICH_EXTENSIONS]);
const rt = (md: string) => richToMarkdown(schema.nodeFromJSON(markdownToDoc(md, true)).content);
const marks = (md: string) => {
  const found: string[] = [];
  schema.nodeFromJSON(markdownToDoc(md, true)).descendants((n) => {
    if (n.isText && n.marks.some((m) => m.type.name === 'highlight')) found.push(n.text ?? '');
  });
  return found;
};

// 浮条定位会量选区位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

afterEach(cleanup);

type Dom = HTMLElement & { editor?: { view: EditorView } };
async function mount(ui: React.ReactElement) {
  const { container } = render(<IssueCatalogProvider spaceId="s1">{ui}</IssueCatalogProvider>);
  const dom = await waitFor(() => {
    const el = container.querySelector('[aria-label="desc"]') as Dom | null;
    if (!el?.editor) throw new Error('editor not ready');
    return el;
  });
  return { dom, view: dom.editor!.view, container };
}
const noop = { onChange: () => {}, onTrigger: () => {}, onKeyDown: () => false };

it('opens an inline attachment through the editor modifier click and keeps the draft', async () => {
  const openExternal = vi.fn();
  const readBlob = vi.fn().mockResolvedValue(new TextEncoder().encode('预览正文'));
  const oldAPI = window.electronAPI;
  window.electronAPI = { openExternal, team: { readBlob } } as never;
  try {
    const { dom } = await mount(<CommentEditor lists initial="看这份 [验收清单.txt](attachment://tblob_check) 和[外部说明](https://example.com/guide)。" label="desc" {...noop} />);
    const link = dom.querySelector('a[href="attachment://tblob_check"]');
    if (!link) throw new Error('编辑器未保留附件链接');
    expect(fireEvent.click(link, { ctrlKey: true })).toBe(false);
    expect(await screen.findByText('预览正文', undefined, { timeout: 5000 })).toBeTruthy();
    expect(readBlob).toHaveBeenCalledWith('tblob_check', expect.any(String));
    expect(openExternal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'action.close' }));
    expect(dom.textContent).toContain('验收清单.txt');
    expect(screen.queryByText('预览正文')).toBeNull();
    fireEvent.click(dom.querySelector('a[href="https://example.com/guide"]')!, { metaKey: true });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/guide');
  } finally {
    window.electronAPI = oldAPI;
  }
});

it('takes the filename and type from the task attachment when the link text is only a label', async () => {
  const readBlob = vi.fn().mockResolvedValue(new TextEncoder().encode('来自任务附件的正文'));
  const oldAPI = window.electronAPI;
  window.electronAPI = { team: { readBlob } } as never;
  try {
    const { dom } = await mount(
      <PreviewSequenceProvider items={[{ id: 'a1', blob_id: 'tblob_check', filename: '验收清单.txt', content_type: 'text/plain', size_bytes: 32 }]}>
        <CommentEditor lists initial="看[这份资料](attachment://tblob_check)。" label="desc" {...noop} />
      </PreviewSequenceProvider>,
    );
    fireEvent.click(dom.querySelector('a[href="attachment://tblob_check"]')!, { metaKey: true });
    expect(await screen.findByText('来自任务附件的正文')).toBeTruthy();
    expect(screen.getByText('验收清单.txt')).toBeTruthy();
  } finally {
    window.electronAPI = oldAPI;
  }
});

/** 一个字一个字打（走输入规则） */
function type(view: EditorView, keys: string) {
  for (const ch of keys) {
    const { from, to } = view.state.selection;
    if (!view.someProp('handleTextInput', (f) => f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)))) {
      view.dispatch(view.state.tr.insertText(ch, from, to));
    }
  }
}

describe('==高亮== 往返', () => {
  it.each(['==高亮==', '前 ==高亮== 后', '==**粗体**==', '==**粗**和*斜*=='])('往返不变：%s', (md) => {
    expect(rt(md)).toBe(md);
  });

  it('链接包在高亮外面时，高亮落到链接文字里', () => {
    expect(rt('==[链接](https://a.b)==')).toBe('[==链接==](https://a.b)');
  });

  it('里面的加粗、链接仍是各自的标记', () => {
    expect(marks('==**粗**和普通==')).toEqual(['粗', '和普通']);
  });

  it('边界规则：空白紧贴记号、空内容、跨空行都不是高亮', () => {
    expect(marks('== 不是 ==')).toEqual([]);
    expect(marks('====')).toEqual([]);
    expect(marks('==跨\n\n块==')).toEqual([]);
    expect(marks('`a==b` 和 ==c==')).toEqual(['c']);
  });

  it('字面的 == 写回时转义，再读回仍是字面文字', () => {
    expect(rt('a \\=\\= b')).toBe('a \\=\\= b');
    expect(marks('a \\=\\= b \\=\\=')).toEqual([]);
  });

  it('标记两侧的空白留在记号外面，否则写回去读不成高亮', () => {
    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: ' 高亮 ', marks: [{ type: 'highlight' }] }] }],
    });
    expect(richToMarkdown(doc.content)).toBe(' ==高亮== ');
  });
});

describe('编辑器输入', () => {
  it('打 ==字== 变成高亮标记', async () => {
    let md = '';
    const { view, dom } = await mount(<CommentEditor lists initial="" label="desc" {...noop} onChange={(v) => (md = v)} />);
    act(() => type(view, '==亮=='));
    expect(md).toBe('==亮==');
    await waitFor(() => expect(dom.querySelector('mark')?.textContent).toBe('亮'));
  });

  it('智能符号：-> 变 →；行内代码和代码块里不换', async () => {
    let md = '';
    const { view } = await mount(<CommentEditor lists initial="a `xy` b\n\n```\npq\n```" label="desc" {...noop} onChange={(v) => (md = v)} />);
    const inside = (needle: string) => {
      let at = 0;
      view.state.doc.descendants((n, pos) => {
        if (n.isText && n.text?.includes(needle)) at = pos + n.text.indexOf(needle) + 1;
      });
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)));
    };
    act(() => {
      inside('xy');
      type(view, '->');
    });
    expect(md).toContain('`x->y`');
    act(() => {
      inside('pq');
      type(view, '->');
    });
    expect(md).toContain('p->q');
    act(() => {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
      type(view, 'x->');
    });
    expect(md).toContain('x→');
  });
});

describe('只读渲染', () => {
  it('TeamMarkdown 把 ==字== 显示成高亮，代码里的不动', () => {
    const { container } = render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={'前 ==亮== 后 ==**粗**== `==代码==`\n\n```\n==块==\n```\n\n== 不是 =='} /></IssueCatalogProvider>);
    expect([...container.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['亮', '粗']);
    expect(container.querySelector('mark strong')?.textContent).toBe('粗');
    expect(container.textContent).toContain('==代码==');
    expect(container.textContent).toContain('==块==');
    expect(container.textContent).toContain('== 不是 ==');
  });
});

describe('浮条', () => {
  it('快捷键提示：Mac 写 ⌘，其余写 Ctrl', () => {
    expect(shortcutLabel('B', false, 'darwin')).toBe('⌘B');
    expect(shortcutLabel('H', true, 'darwin')).toBe('⌘⇧H');
    expect(shortcutLabel('B', false, 'win32')).toBe('Ctrl+B');
    expect(shortcutLabel('S', true, 'linux')).toBe('Ctrl+Shift+S');
  });

  it('子任务标题：折叠空白、取前 200 字', () => {
    expect(subIssueTitle('  修一下\n\n  登录  页 ')).toBe('修一下 登录 页');
    expect(subIssueTitle('字'.repeat(300))).toHaveLength(200);
    expect(subIssueTitle(' \n ')).toBe('');
  });

  async function selectAll(view: EditorView) {
    act(() => {
      view.focus();
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, view.state.doc.content.size - 1)));
    });
  }
  const button = (container: HTMLElement, label: string) => container.ownerDocument.querySelector(`[data-bubble-action="${label}"]`) as HTMLElement | null;

  it('没给 onCreateSubIssue 就没有「创建子任务」按钮', async () => {
    const { view, container } = await mount(<CommentEditor lists initial="选我" label="desc" {...noop} />);
    await selectAll(view);
    await waitFor(() => expect(button(container, 'editor.bold')).toBeTruthy());
    expect(button(container, 'editor.subIssue')).toBeNull();
    expect(button(container, 'editor.highlight')).toBeTruthy();
  });

  it('点「创建子任务」：标题是选区、选区换成任务提及；失败 toast 且原文不动', async () => {
    const create = vi.fn().mockResolvedValueOnce({ id: 'i9', identifier: 'ACM-9' }).mockRejectedValueOnce(new Error('没有权限'));
    let md = '';
    const { view, container } = await mount(
      <CommentEditor lists initial={'修   登录\n页面'} label="desc" {...noop} onChange={(v) => (md = v)} onCreateSubIssue={create} />,
    );
    await selectAll(view);
    await waitFor(() => expect(button(container, 'editor.subIssue')).toBeTruthy());
    fireEvent.click(button(container, 'editor.subIssue')!);
    await waitFor(() => expect(create).toHaveBeenCalledWith('修 登录 页面'));
    await waitFor(() => expect(md.trim()).toBe('[ACM-9](mention://issue/i9)'));
    expect(toast.success).toHaveBeenCalledWith('editor.subIssueCreated:ACM-9');

    // 失败：原文不动
    act(() => view.dispatch(view.state.tr.insertText('另一句', 1)));
    await selectAll(view);
    const before = md;
    await waitFor(() => expect(button(container, 'editor.subIssue')).toBeTruthy());
    fireEvent.click(button(container, 'editor.subIssue')!);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('没有权限'));
    expect(md).toBe(before);
  });
});

describe('选中文字的格式：浮条、快捷键、智能标点', () => {
  const selectAll = (view: EditorView) =>
    act(() => {
      view.focus();
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, view.state.doc.content.size - 1)));
    });
  const bubble = (label: string) => document.querySelector(`[data-bubble-action="${label}"]`) as HTMLElement | null;

  it('选中文字点「加粗」存成 **，再点「标题 2」存成 ## 开头；浮条有链接、列表、引用', async () => {
    let md = '';
    const { view } = await mount(<CommentEditor lists initial="写点东西" label="desc" {...noop} onChange={(v) => (md = v)} />);
    selectAll(view);
    await waitFor(() => expect(bubble('editor.bold')).toBeTruthy());
    for (const label of ['editor.link', 'editor.bulletList', 'editor.quote']) expect(bubble(label)).toBeTruthy();
    fireEvent.click(bubble('editor.bold')!);
    await waitFor(() => expect(md.trim()).toBe('**写点东西**'));

    selectAll(view);
    await waitFor(() => expect(bubble('editor.heading2')).toBeTruthy());
    fireEvent.click(bubble('editor.heading2')!);
    await waitFor(() => expect(md.trim()).toMatch(/^## /));
  });

  it('选中文字按 Ctrl+B 加粗存成 **', async () => {
    let md = '';
    const { view } = await mount(<CommentEditor lists initial="字" label="desc" {...noop} onChange={(v) => (md = v)} />);
    selectAll(view);
    fireEvent.keyDown(view.dom, { key: 'b', ctrlKey: true });
    await waitFor(() => expect(md.trim()).toBe('**字**'));
  });

  it('选中文字按 Ctrl+I 斜体存成 *', async () => {
    let md = '';
    const { view } = await mount(<CommentEditor lists initial="字" label="desc" {...noop} onChange={(v) => (md = v)} />);
    selectAll(view);
    fireEvent.keyDown(view.dom, { key: 'i', ctrlKey: true });
    await waitFor(() => expect(md.trim()).toBe('*字*'));
  });

  it('选中文字点「高亮」：显示成高亮、存成 ==…==；再按 Ctrl+Shift+H 取消', async () => {
    let md = '';
    const { view, dom } = await mount(<CommentEditor lists initial="亮点" label="desc" {...noop} onChange={(v) => (md = v)} />);
    selectAll(view);
    await waitFor(() => expect(bubble('editor.highlight')).toBeTruthy());
    fireEvent.click(bubble('editor.highlight')!);
    await waitFor(() => expect(md.trim()).toBe('==亮点=='));
    expect(dom.querySelector('mark')?.textContent).toBe('亮点');

    selectAll(view);
    fireEvent.keyDown(view.dom, { key: 'h', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(md.trim()).toBe('亮点'));
    expect(dom.querySelector('mark')).toBeNull();
  });

  it('浮条按钮的提示里写着快捷键：Ctrl+B，高亮是 Ctrl+Shift+H', async () => {
    const { view } = await mount(<CommentEditor lists initial="选我" label="desc" {...noop} />);
    selectAll(view);
    await waitFor(() => expect(bubble('editor.bold')).toBeTruthy());
    act(() => bubble('editor.bold')!.focus());
    await waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Ctrl+B'));
    act(() => bubble('editor.highlight')!.focus());
    await waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Ctrl+Shift+H'));
  });

  it('打 ... 变成 …', async () => {
    let md = '';
    const { view } = await mount(<CommentEditor lists initial="" label="desc" {...noop} onChange={(v) => (md = v)} />);
    act(() => type(view, 'a...'));
    expect(md).toBe('a…');
  });
});
