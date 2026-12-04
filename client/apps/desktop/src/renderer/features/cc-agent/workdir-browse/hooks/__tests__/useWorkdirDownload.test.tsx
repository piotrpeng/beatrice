// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ download: vi.fn(), onDownloadProgress: vi.fn(), toastSuccess: vi.fn(), toastError: vi.fn() }));
vi.mock('@/lib/fileBrowserTransport', () => ({ fileBrowserApiFor: () => ({ download: mocks.download }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, options: { defaultValue?: string }) => options.defaultValue ?? _key }) }));

import { useWorkdirDownload } from '../useWorkdirDownload';

describe('useWorkdirDownload', () => {
  let progressListener: (event: {
    downloadId: string;
    workdir: string;
    phase: 'preparing' | 'downloading';
    totalFiles: number;
    totalBytes: number;
    completedFiles: number;
    completedBytes: number;
    currentPath: string | null;
  }) => void;
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.onDownloadProgress.mockImplementation((cb) => { progressListener = cb; return vi.fn(); });
    vi.stubGlobal('window', { electronAPI: { fileBrowser: { onDownloadProgress: mocks.onDownloadProgress } } });
    vi.stubGlobal('crypto', { randomUUID: () => 'download-id' });
  });

  it('correlates progress and prevents duplicate starts', async () => {
    let resolve!: (value: { ok: true; canceled: false; files: number }) => void;
    mocks.download.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const { result } = renderHook(() => useWorkdirDownload({ workdir: '/work', remoteHostId: 'awb' }));
    let first!: Promise<void>;
    act(() => { first = result.current.download('dir'); });
    act(() => { void result.current.download('other'); });
    expect(mocks.download).toHaveBeenCalledTimes(1);
    expect(mocks.download).toHaveBeenCalledWith(expect.objectContaining({ downloadId: 'download-id', relPath: 'dir' }));
    act(() => progressListener({ downloadId: 'other', workdir: '/work', phase: 'downloading', totalFiles: 1, totalBytes: 4, completedFiles: 0, completedBytes: 2, currentPath: 'dir/a' }));
    expect(result.current.progress?.phase).toBe('preparing');
    act(() => progressListener({ downloadId: 'download-id', workdir: '/work', phase: 'downloading', totalFiles: 1, totalBytes: 4, completedFiles: 0, completedBytes: 2, currentPath: 'dir/a' }));
    expect(result.current.progress?.completedBytes).toBe(2);
    await act(async () => { resolve({ ok: true, canceled: false, files: 1 }); await first; });
    expect(result.current.progress).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalled();
  });

  it('does not report a canceled picker as success', async () => {
    mocks.download.mockResolvedValue({ ok: true, canceled: true });
    const { result } = renderHook(() => useWorkdirDownload({ workdir: '/work' }));
    await act(() => result.current.download('a.txt'));
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
