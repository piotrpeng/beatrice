// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));

import { CommentEditor, type CommentEditorHandle } from '../CommentEditor';
import type { UploadedFile } from '../uploadPlaceholder';

afterEach(() => {
  cleanup();
  toastError.mockReset();
});

type Ed = HTMLElement & { editor: { view: object; getJSON: () => unknown; commands: { insertContent: (c: unknown) => void } } };

function paste(target: Element, files: File[]) {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
}
const drop = (target: Element, files: File[]) => {
  const event = new Event('drop', { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown; clientX: number; clientY: number };
  event.dataTransfer = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
};

function setup(upload: (f: File) => Promise<UploadedFile | null>) {
  const onChange = vi.fn();
  const onUploadingChange = vi.fn();
  const onFiles = vi.fn();
  const ref = { current: null as CommentEditorHandle | null };
  render(
    <CommentEditor
      lists
      ref={(h) => {
        ref.current = h;
      }}
      label="box"
      initial=""
      onChange={onChange}
      onTrigger={() => {}}
      onKeyDown={() => false}
      onFiles={onFiles}
      onUploadFile={upload}
      onUploadingChange={onUploadingChange}
    />,
  );
  return { onChange, onUploadingChange, onFiles, ref };
}
const png = (name = 'a.png') => new File(['x'], name, { type: 'image/png' });

describe('upload placeholder', () => {
  it('shows at once, never reaches the Markdown, and is swapped in place for the image', async () => {
    let finish: (b: UploadedFile) => void = () => {};
    const { onChange, onUploadingChange, ref } = setup(() => new Promise((r) => (finish = r)));
    const ed = (await screen.findByLabelText('box')) as Ed;
    act(() => ed.editor.commands.insertContent('before'));
    onChange.mockClear();
    paste(ed, [png()]);
    await waitFor(() => expect(document.querySelector('[data-upload-state="uploading"]')).toBeTruthy());
    expect(ref.current?.hasActiveUploads()).toBe(true);
    expect(onUploadingChange).toHaveBeenLastCalledWith(true);
    // 占位不进 Markdown，也不触发保存
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => finish({ id: 'b1', filename: 'a.png', content_type: 'image/png' }));
    expect(document.querySelector('[data-upload-placeholder]')).toBeNull();
    expect(ref.current?.hasActiveUploads()).toBe(false);
    expect(onUploadingChange).toHaveBeenLastCalledWith(false);
    expect(onChange).toHaveBeenLastCalledWith('before![a.png](attachment://b1)');
  });

  it('a failed upload turns the placeholder red with a remove button and a toast; it blocks until removed', async () => {
    const { onChange, ref } = setup(() => Promise.reject(new Error('too big')));
    const ed = (await screen.findByLabelText('box')) as Ed;
    paste(ed, [png('big.png')]);
    await waitFor(() => expect(document.querySelector('[data-upload-state="failed"]')).toBeTruthy());
    expect(toastError).toHaveBeenCalled();
    expect(ref.current?.hasActiveUploads()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'upload.remove' }));
    expect(document.querySelector('[data-upload-placeholder]')).toBeNull();
    expect(ref.current?.hasActiveUploads()).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a non-image gets no placeholder and goes to onFiles (the tray); null from the host just removes the placeholder', async () => {
    const results: (UploadedFile | null)[] = [null];
    const { onChange, onFiles, ref } = setup(async () => results.shift() ?? null);
    const ed = (await screen.findByLabelText('box')) as Ed;
    const pdf = new File(['x'], 'spec.pdf', { type: 'application/pdf' });
    paste(ed, [pdf]);
    expect(onFiles).toHaveBeenCalledWith([pdf]);
    expect(document.querySelector('[data-upload-placeholder]')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    paste(ed, [png('gone.png')]);
    await waitFor(() => expect(results).toHaveLength(0));
    await waitFor(() => expect(ref.current?.hasActiveUploads()).toBe(false));
    expect(document.querySelector('[data-upload-placeholder]')).toBeNull();
  });

  it('dropping files places one placeholder per file', async () => {
    const pending: ((b: UploadedFile) => void)[] = [];
    const { ref } = setup(() => new Promise((r) => pending.push(r)));
    const ed = (await screen.findByLabelText('box')) as Ed;
    // jsdom 没有版面，按坐标找不到落点：固定成文档开头
    Object.assign(ed.editor.view, { posAtCoords: () => ({ pos: 1, inside: -1 }) });
    drop(ed, [png('1.png'), png('2.png')]);
    await waitFor(() => expect(document.querySelectorAll('[data-upload-placeholder]')).toHaveLength(2));
    expect(ref.current?.hasActiveUploads()).toBe(true);
  });
});
