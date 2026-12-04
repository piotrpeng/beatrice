// @vitest-environment jsdom
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { readBlob, readBlobThumbnail, saveBlob, toast } = vi.hoisted(() => ({
  readBlob: vi.fn(),
  readBlobThumbnail: vi.fn(),
  saveBlob: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { readBlob, readBlobThumbnail, saveBlob } }));
vi.mock('../../issues/attachments', () => ({
  AttachmentPreviewLayer: () => <div data-testid="preview" />,
  useOpenPreviewItem: () => undefined,
}));

import { AttachmentImage } from '../attachmentImage';
import { CommentEditor } from '../CommentEditor';

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  readBlob.mockResolvedValue(new Uint8Array([1]));
  saveBlob.mockResolvedValue(true);
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});

async function mountEditor(initial: string) {
  let md = initial;
  const { container } = render(
    <CommentEditor lists initial={initial} label="desc" onChange={(v) => (md = v)} onTrigger={() => {}} onKeyDown={() => false} />,
  );
  const dom = await waitFor(() => {
    const el = container.querySelector('[aria-label="desc"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
    if (!el?.editor) throw new Error('editor not ready');
    return el;
  });
  return { dom, view: dom.editor!.view, md: () => md };
}

/** 走编辑器的按键处理链（扩展快捷键 + editorProps），返回有没有被吃掉 */
const press = (view: EditorView, key: string, shiftKey = false) => {
  const ev = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
  let handled = false;
  act(() => {
    handled = view.someProp('handleKeyDown', (f) => f(view, ev)) === true;
  });
  return handled;
};

/** 光标放到第 n 个（从 0 起）列表项的段落末尾 */
function cursorInItem(view: EditorView, n: number) {
  let at = -1;
  let i = 0;
  view.state.doc.descendants((node, pos) => {
    if (node.type.name === 'listItem' && i++ === n && at < 0) at = pos + 1 + node.firstChild!.nodeSize - 1;
  });
  act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at))));
}

describe('列表里 Tab / Shift-Tab', () => {
  it('Tab 把第二项缩进到第一项下面，Shift-Tab 退回来；第一项 Tab 不动但也吞掉，焦点不出编辑器', async () => {
    const { view, md } = await mountEditor('- 甲\n- 乙');
    cursorInItem(view, 1);
    expect(press(view, 'Tab')).toBe(true);
    expect(md()).toBe('- 甲\n  - 乙');
    expect(press(view, 'Tab', true)).toBe(true);
    expect(md()).toBe('- 甲\n- 乙');
    cursorInItem(view, 0);
    expect(press(view, 'Tab')).toBe(true);
    expect(md()).toBe('- 甲\n- 乙');
  });

  it('待办项同样缩进，勾选状态带着走', async () => {
    const { view, md } = await mountEditor('- [ ] 甲\n- [x] 乙');
    cursorInItem(view, 1);
    expect(press(view, 'Tab')).toBe(true);
    expect(md()).toBe('- [ ] 甲\n  - [x] 乙');
  });

  it('从第一项起选中多项再 Tab：第一项留作锚点，其余缩进到它下面', async () => {
    const { view, md } = await mountEditor('- 甲\n- 乙\n- 丙');
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3, view.state.doc.content.size - 3))));
    expect(press(view, 'Tab')).toBe(true);
    expect(md()).toBe('- 甲\n  - 乙\n  - 丙');
  });

  it('不在列表里时 Tab 不接管', async () => {
    const { view } = await mountEditor('普通段落');
    expect(press(view, 'Tab')).toBe(false);
  });
});

describe('编辑器里的链接悬停卡片', () => {
  it('鼠标停在 http 链接上出地址卡片，带复制和打开', async () => {
    const { dom } = await mountEditor('[acc 链接](https://example.com/acc)');
    fireEvent.mouseOver(dom.querySelector('a')!);
    const card = await screen.findByRole('dialog', { name: 'hoverCard.link' }, { timeout: 2000 });
    expect(card.textContent).toContain('https://example.com/acc');
    expect(screen.getByLabelText('hoverCard.copyLink')).toBeTruthy();
    expect(screen.getByLabelText('hoverCard.openLink')).toBeTruthy();
  });
  it('鼠标移开链接后地址卡片消失', async () => {
    const { dom } = await mountEditor('[acc 链接](https://example.com/acc)');
    fireEvent.mouseOver(dom.querySelector('a')!);
    await screen.findByRole('dialog', { name: 'hoverCard.link' }, { timeout: 2000 });
    fireEvent.mouseOut(dom.querySelector('a')!);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'hoverCard.link' })).toBeNull(), { timeout: 2000 });
  });
});

describe('图片悬停工具条', () => {
  const mount = (onDelete?: () => void) => render(<AttachmentImage src="attachment://b1" alt="shot.png" onDelete={onDelete} />);

  it('查看 / 下载 / 复制链接 / 复制图片；可编辑时才有删除', async () => {
    const view = mount();
    await view.findByRole('img');
    for (const k of ['view', 'download', 'copyLink', 'copyImage']) expect(view.getByLabelText(`image.${k}`)).toBeTruthy();
    expect(view.queryByLabelText('image.delete')).toBeNull();
    view.unmount();

    const onDelete = vi.fn();
    const editable = mount(onDelete);
    await editable.findByRole('img');
    fireEvent.click(editable.getByLabelText('image.delete'));
    expect(onDelete).toHaveBeenCalledOnce();
  });

  it('点查看打开看图层，点下载走另存为，复制链接写入图片引用', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const view = mount();
    await view.findByRole('img');
    fireEvent.click(view.getByLabelText('image.view'));
    expect(view.getByTestId('preview')).toBeTruthy();
    fireEvent.click(view.getByLabelText('image.download'));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledWith('b1', 'shot.png'));
    fireEvent.click(view.getByLabelText('image.copyLink'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('![shot.png](attachment://b1)'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('image.linkCopied'));
  });

  it('复制缩略图时读取并解码原图', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const decode = vi.fn().mockResolvedValue(undefined);
    const drawImage = vi.fn();
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementation((callback) => callback(new Blob(['original'], { type: 'image/png' })));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    vi.stubGlobal('ClipboardItem', class { constructor(readonly payload: unknown) {} });
    vi.stubGlobal('Image', class {
      src = '';
      naturalWidth = 1280;
      naturalHeight = 720;
      decode = decode;
    });
    try {
      readBlobThumbnail.mockResolvedValue(new Uint8Array([1]));
      const view = render(<AttachmentImage src="attachment://compact-original" alt="shot.png" compact />);
      await view.findByRole('img');
      expect(readBlobThumbnail).toHaveBeenCalled();
      expect(readBlob).not.toHaveBeenCalled();
      fireEvent.click(view.getByLabelText('image.copyImage'));
      await waitFor(() => expect(drawImage).toHaveBeenCalled());
      expect(readBlob.mock.calls[0][0]).toBe('compact-original');
      expect(decode).toHaveBeenCalledOnce();
      expect(drawImage.mock.calls[0][0].naturalWidth).toBe(1280);
    } finally {
      getContext.mockRestore();
      toBlob.mockRestore();
      vi.unstubAllGlobals();
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('悬停和键盘聚焦才浮动，触屏编辑时点图打开工具条而非预览', async () => {
    const view = mount(vi.fn());
    const image = await view.findByRole('img');
    const toolbar = view.getByLabelText('image.view').closest<HTMLElement>('[data-image-toolbar]')!;
    expect(toolbar.style.position).toBe('');

    fireEvent.pointerEnter(image);
    expect(toolbar.style.position).toBe('fixed');
    fireEvent.pointerLeave(image);
    expect(toolbar.style.position).toBe('');

    fireEvent.focus(view.getByLabelText('image.view'));
    expect(toolbar.style.position).toBe('fixed');
    fireEvent.blur(view.getByLabelText('image.view'));
    expect(toolbar.style.position).toBe('');

    const tap = new MouseEvent('click', { bubbles: true });
    Object.defineProperty(tap, 'pointerType', { value: 'touch' });
    fireEvent(image, tap);
    expect(toolbar.style.position).toBe('fixed');
    expect(view.queryByTestId('preview')).toBeNull();
    fireEvent.pointerDown(document.body);
    expect(toolbar.style.position).toBe('');
  });
});

describe('打字优先（照 Solo ChatInput）', () => {
  it('真实键入和删除键开窗，程序性改正文不开窗', async () => {
    const { isComposerTypingRecently, __resetComposerTypingActivityForTest } = await import('@/lib/composerTypingActivity');
    __resetComposerTypingActivityForTest();
    const { view } = await mountEditor('hello');
    act(() => { view.dispatch(view.state.tr.insertText('x')); });
    expect(isComposerTypingRecently()).toBe(false);
    act(() => { view.someProp('handleTextInput', (f) => f(view, 1, 1, 'y', () => view.state.tr)); });
    expect(isComposerTypingRecently()).toBe(true);
    __resetComposerTypingActivityForTest();
    press(view, 'Backspace');
    expect(isComposerTypingRecently()).toBe(true);
    __resetComposerTypingActivityForTest();
  });
});
