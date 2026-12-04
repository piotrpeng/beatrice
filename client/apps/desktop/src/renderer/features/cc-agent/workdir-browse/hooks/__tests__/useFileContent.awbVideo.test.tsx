// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  readFile: vi.fn(),
  stat: vi.fn(),
}));

vi.mock('@/lib/fileBrowserTransport', () => ({
  fileBrowserApiFor: () => api,
  onFileTreeEventFor: () => () => undefined,
}));

import { useFileContent } from '../useFileContent';

const stat = { relPath: 'video/a.mp4', type: 'file', size: 5_645_552, mtimeMs: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  api.stat.mockResolvedValue(stat);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    fileBrowser: { fetchRemote: vi.fn(), onTransferProgress: () => () => undefined, cachePut: vi.fn() },
  };
});

describe('useFileContent — AWB video', () => {
  it('only stats the video so the preview can stream it by range', async () => {
    const { result } = renderHook(() => useFileContent('awb://default', 'video/a.mp4', 'awb'));

    await waitFor(() => expect(result.current.content).toEqual({ kind: 'binary', stat }));
    expect(api.stat).toHaveBeenCalledWith({ workdir: 'awb://default', relPath: 'video/a.mp4', remoteHostId: 'awb' });
    expect(api.readFile).not.toHaveBeenCalled();
    expect(window.electronAPI.fileBrowser.fetchRemote).not.toHaveBeenCalled();
  });
});
