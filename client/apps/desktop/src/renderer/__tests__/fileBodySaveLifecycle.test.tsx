// @vitest-environment jsdom
import React, { createRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { transferableAbortController } from 'node:util';
import { createMemoryRouter, RouterProvider, useNavigate } from 'react-router-dom';
import { useFileRouteLeaveGuard } from '../features/cc-agent/workdir-browse/hooks/useFileRouteLeaveGuard';
import { useConfirmSwitchAwayIfDirty } from '../features/cc-agent/workdir-browse/hooks/useConfirmSwitchAwayIfDirty';
import { FileBodyView, type FileBodyHandle } from '../features/cc-agent/workdir-browse/FileBodyView';
const mocks = vi.hoisted(() => ({ write: vi.fn(), success: vi.fn(), error: vi.fn(), confirmThree: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => mocks }));
vi.mock('@/lib/fileBrowserTransport', () => ({ fileBrowserApiFor: () => ({ writeFile: mocks.write }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.success, error: mocks.error } }));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useAppShortcut', () => ({ useAppShortcut: () => {} }));
vi.mock('@/components/find-in-page/findInPageOwnership', () => ({ acquireFindInPage: () => () => {}, getTextPreviewSearchHost: () => null }));
vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const React = await import('react');
  return { PlaintextEditor: React.forwardRef((props: any, ref) => {
    const [value, setValue] = React.useState(props.initialValue);
    const current = React.useRef(value); current.current = value;
    React.useImperativeHandle(ref, () => ({ getValue: () => current.current, setValue: (next: string) => { current.current = next; setValue(next); props.onChange?.(next); }, search: { clear() {}, findAll: () => 0 }, getSelectionText: () => null, getSelectionLineRange: () => null }));
    return <textarea aria-label="editor" value={value} readOnly={props.readOnly} onChange={(e) => { current.current = e.target.value; setValue(e.target.value); props.onChange?.(e.target.value); }} />;
  }) };
});
vi.mock('@/components/markdown/MermaidLightboxHost', () => ({ MermaidLightboxHost: () => null }));
vi.mock('@/components/markdown/MermaidSourceEditor', () => ({ MermaidSourceEditorHost: () => null }));
vi.mock('@/components/markdown/MarkdownImageLightboxHost', () => ({ MarkdownImageLightboxHost: () => null }));
vi.mock('@/components/chat/SelectionQuoteButton', () => ({ SelectionQuoteButton: () => null }));
vi.mock('../features/cc-agent/workdir-browse/DrawioPreview', () => ({ DrawioPreview: () => null }));
vi.mock('../features/cc-agent/workdir-browse/ImagePreview', () => ({ ImagePreview: ({ sourceUrl }: { sourceUrl: string }) => <span data-testid="svg-preview">{sourceUrl}</span> }));
vi.mock('../features/cc-agent/workdir-browse/PdfPreview', () => ({ PdfPreview: () => null }));
vi.mock('../features/cc-agent/workdir-browse/OpenInSystemActions', () => ({ OpenInSystemActions: () => null }));
vi.mock('../features/cc-agent/workdir-browse/UnrenderablePlaceholder', () => ({ UnrenderablePlaceholder: () => null }));
vi.mock('../features/cc-agent/workdir-browse/DocSearchBar', () => ({ DocSearchBar: () => null }));
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });
function delayedWrite() {
  let done!: (value: any) => void;
  mocks.write.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
  return () => done({ ok: true, size: 1, mtimeMs: 1 });
}
function content(value = 'before') { return { kind: 'text' as const, relPath: 'note.txt', content: value, size: value.length, mtimeMs: 1, truncated: false }; }
async function edit(value: string) {
  await waitFor(() => expect((screen.getByLabelText('editor') as HTMLTextAreaElement).readOnly).toBe(false));
  fireEvent.change(screen.getByLabelText('editor'), { target: { value } });
}
function Host({ workdir = 'awb://one', file = 'note.txt', handle, saved }: { workdir?: string; file?: string; handle: React.RefObject<FileBodyHandle | null>; saved: ReturnType<typeof vi.fn> }) {
  const [data, setData] = useState(content());
  return <FileBodyView ref={handle} workdir={workdir} remoteHostId="awb" relPath={file} content={{ ...data, relPath: file }} onSaved={(next) => { saved(next); setData({ ...next, kind: 'text', relPath: file }); }} />;
}
describe('FileBodyView uses the save coordinator with real React lifecycle', () => {
  it('defaults SVG to an inert image and retains unsaved edits when switching views', async () => {
    render(<Host file="diagram.svg" handle={createRef<FileBodyHandle>()} saved={vi.fn()} />);
    expect(screen.getByTestId('svg-preview').textContent).toBe('data:image/svg+xml;charset=utf-8,before');
    fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.source' }));
    await edit('<svg />');
    fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.rendered' }));
    expect(screen.getByTestId('svg-preview').textContent).toContain('%3Csvg%20%2F%3E');
    fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.source' }));
    expect((screen.getByLabelText('editor') as HTMLTextAreaElement).value).toBe('<svg />');
  });

  it('a successful old response cannot replace input typed while saving', async () => {
    const done = delayedWrite(); const handle = createRef<FileBodyHandle>(); const saved = vi.fn();
    render(<Host handle={handle} saved={saved} />); await edit('A');
    let result!: Promise<boolean>; act(() => { result = handle.current!.save(); });
    await waitFor(() => expect(mocks.write).toHaveBeenCalledOnce()); await edit('A+B');
    await act(async () => { done(); await result; });
    expect((screen.getByLabelText('editor') as HTMLTextAreaElement).value).toBe('A+B');
    expect(handle.current!.isDirty()).toBe(true);
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ content: 'A' }));
  });
  it('a real editor with an in-flight write can explicitly discard and switch files without a second route dialog', async () => {
    const native = transferableAbortController();
    vi.stubGlobal('AbortController', native.constructor); vi.stubGlobal('AbortSignal', native.signal.constructor);
    const done = delayedWrite(); const handle = createRef<FileBodyHandle>(); const saved = vi.fn();
    mocks.confirmThree.mockResolvedValue('tertiary');
    function Files() {
      const navigate = useNavigate();
      useFileRouteLeaveGuard(handle, 'note.txt');
      const confirmSwitch = useConfirmSwitchAwayIfDirty();
      return <><Host handle={handle} saved={saved} /><button onClick={async () => { if (await confirmSwitch('note.txt', 'other.txt')) navigate('/other'); }}>switch</button></>;
    }
    const router = createMemoryRouter([{ path: '/files', element: <Files /> }, { path: '/other', element: <div>other file</div> }], { initialEntries: ['/files'] });
    render(<RouterProvider router={router} />); await edit('A');
    let result!: Promise<boolean>; act(() => { result = handle.current!.save(); });
    await waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByText('switch')); await screen.findByText('other file');
    expect(mocks.confirmThree).toHaveBeenCalledOnce();
    await act(async () => { done(); await result; }); expect(saved).not.toHaveBeenCalled();
    router.dispose();
  });
  it('explicit discard while saving immediately releases the dirty guard and ignores completion callbacks', async () => {
    const done = delayedWrite(); const handle = createRef<FileBodyHandle>(); const saved = vi.fn();
    render(<Host handle={handle} saved={saved} />); await edit('A');
    let result!: Promise<boolean>; act(() => { result = handle.current!.save(); });
    await waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    act(() => handle.current!.discard());
    expect(handle.current!.isDirty()).toBe(false);
    await act(async () => { done(); await result; });
    expect(handle.current!.isDirty()).toBe(false); expect(saved).not.toHaveBeenCalled();
  });
  it('write rejection keeps the current input dirty and allows an explicit retry', async () => {
    mocks.write.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: true, size: 1, mtimeMs: 2 });
    const handle = createRef<FileBodyHandle>(); const saved = vi.fn();
    render(<Host handle={handle} saved={saved} />); await edit('A');
    await act(async () => { expect(await handle.current!.save()).toBe(false); });
    expect((screen.getByLabelText('editor') as HTMLTextAreaElement).value).toBe('A');
    expect(handle.current!.isDirty()).toBe(true); expect(saved).not.toHaveBeenCalled();
    await act(async () => { expect(await handle.current!.save()).toBe(true); });
    expect(handle.current!.isDirty()).toBe(false);
  });
  it('late completion for the same relative name on a new workdir cannot mutate the new editor', async () => {
    const done = delayedWrite(); const handle = createRef<FileBodyHandle>(); const saved = vi.fn();
    const view = render(<Host handle={handle} saved={saved} />); await edit('A');
    let result!: Promise<boolean>; act(() => { result = handle.current!.save(); });
    await waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    view.rerender(<Host workdir="awb://two" handle={handle} saved={saved} />); await edit('new-file');
    await act(async () => { done(); await result; });
    expect((screen.getByLabelText('editor') as HTMLTextAreaElement).value).toBe('new-file');
    expect(handle.current!.isDirty()).toBe(true); expect(saved).not.toHaveBeenCalled();
  });
  it('markdown debounce retains and eventually saves input typed during the preceding request', async () => {
    vi.useFakeTimers();
    const done = delayedWrite(); mocks.write.mockResolvedValue({ ok: true, size: 20, mtimeMs: 2 });
    const handle = createRef<FileBodyHandle>(); const saved = vi.fn();
    render(<Host file="note.md" handle={handle} saved={saved} />);
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: '# A' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(mocks.write).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: '# A\ntrailing' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(mocks.write).toHaveBeenCalledOnce();
    await act(async () => { done(); await Promise.resolve(); });
    expect((screen.getByLabelText('editor') as HTMLTextAreaElement).value).toBe('# A\ntrailing');
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(mocks.write).toHaveBeenCalledTimes(2);
    expect(mocks.write.mock.calls[1][0].content).toBe('# A\ntrailing');
    expect(handle.current!.isDirty()).toBe(false);
  });
  it('markdown reverting to the pre-save baseline still gets a trailing save after the request changes disk', async () => {
    vi.useFakeTimers();
    const done = delayedWrite(); mocks.write.mockResolvedValue({ ok: true, size: 6, mtimeMs: 2 });
    const handle = createRef<FileBodyHandle>(); const saved = vi.fn();
    render(<Host file="note.md" handle={handle} saved={saved} />);
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: '# A' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: 'before' } });
    await act(async () => { done(); await Promise.resolve(); });
    expect((screen.getByLabelText('editor') as HTMLTextAreaElement).value).toBe('before');
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(mocks.write).toHaveBeenCalledTimes(2);
    expect(mocks.write.mock.calls[1][0].content).toBe('before');
  });
  it('markdown unload queues trailing input after the current write, without a dialog or new editor callbacks', async () => {
    const done = delayedWrite(); mocks.write.mockResolvedValue({ ok: true, size: 20, mtimeMs: 2 });
    const handle = createRef<FileBodyHandle>(); const saved = vi.fn();
    const view = render(<Host file="note.md" handle={handle} saved={saved} />); await edit('# A');
    let result!: Promise<boolean>; act(() => { result = handle.current!.save(); });
    await waitFor(() => expect(mocks.write).toHaveBeenCalledOnce()); await edit('# A\ntrailing'); view.unmount();
    await act(async () => { done(); await result; });
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(2));
    expect(mocks.write.mock.calls[1][0]).toEqual(expect.objectContaining({ relPath: 'note.md', content: '# A\ntrailing' }));
    expect(saved).not.toHaveBeenCalled();
  });
});
