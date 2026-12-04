// Modified by the Kwork project.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchChatFileWithToasts } from '../lib/remoteFileOpen';
import { getToastSnapshot, toast } from '../lib/toast';
import { getFileTransferToasts } from '../lib/fileTransferToasts';
import messages from '../i18n/locales/en/common.json';
import {
  createFileTransferProgressValues,
  observeFileTransferProgressText,
} from '../lib/fileTransferProgress';

vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string, values: Record<string, unknown> = {}) => {
      const text =
        messages.chat.remoteFile[key.split('.').at(-1)! as keyof typeof messages.chat.remoteFile];
      return (text ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));
    },
  },
}));

type Progress = Parameters<
  Parameters<Window['electronAPI']['fileBrowser']['onTransferProgress']>[0]
>[0];
const origin = { kind: 'awb' as const };
// Remote POSIX paths are protocol values, independent of the test host OS.
const workdir = 'awb://default';
const absPath = '/data/operators/alice/workspaces/default/file.zip';
const listeners = new Set<(e: Progress) => void>();
const chatFetch = vi.fn();
const chatCancel = vi.fn();
const success = { ok: true as const, cachePath: '/cache/file.zip', stale: false, size: 4096 };

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emit(requestId: string, received: number, total = 4096) {
  for (const listener of listeners)
    listener({ requestId, workdir, relPath: absPath, received, total, phase: 'download' });
}

const active = () => [
  ...getFileTransferToasts(),
  ...getToastSnapshot().filter((item) => !item.exiting),
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  chatFetch.mockReset();
  chatCancel.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('window', {
    electronAPI: {
      fileBrowser: {
        chatFetch,
        chatCancel,
        onTransferProgress: (listener: (e: Progress) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
  });
});

afterEach(() => {
  toast.dismissAll();
  vi.runAllTimers();
  listeners.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('remote file transfer toasts', () => {
  it('preview observers ignore other requests and stop immediately on unmount', () => {
    const a = vi.fn();
    const b = vi.fn();
    const first = observeFileTransferProgressText(a);
    const second = observeFileTransferProgressText(b);
    emit(first.requestId, 1024);
    expect(a).toHaveBeenLastCalledWith('Downloading… 25% · —');
    expect(b).not.toHaveBeenCalled();
    first.dispose();
    first.dispose();
    emit(first.requestId, 2048);
    emit(second.requestId, 3072);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenLastCalledWith('Downloading… 75% · —');
    second.dispose();
    expect(listeners.size).toBe(0);
  });

  it('resets speed when bytes fall within a sample window and clamps percentage', () => {
    const sample = createFileTransferProgressValues();
    sample({ received: 0, total: 4096 });
    vi.advanceTimersByTime(1000);
    expect(sample({ received: 2048, total: 4096 }).speed).toBe('2.0 KB/s');
    vi.advanceTimersByTime(100);
    sample({ received: 3072, total: 4096 });
    // Lower than the latest event but higher than the speed sample's 2048 bytes.
    expect(sample({ received: 2500, total: 4096 }).speed).toBe('—');
    expect(sample({ received: 5000, total: 4096 }).percent).toBe(100);
    expect(sample({ received: 10, total: 0 }).percent).toBeUndefined();
  });

  it('keeps cache hits silent and removes the progress subscription', async () => {
    chatFetch.mockResolvedValue(success);
    await expect(fetchChatFileWithToasts(origin, workdir, absPath)).resolves.toBe(
      success.cachePath,
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(active()).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it('shows a persistent spinner, updates percentage and measured speed in place, and dismisses on success', async () => {
    const result = deferred<typeof success>();
    chatFetch.mockReturnValue(result.promise);
    const pending = fetchChatFileWithToasts(origin, workdir, absPath);
    const { requestId, origin: wire } = chatFetch.mock.calls[0][0];
    expect(wire).toEqual({ kind: 'ssh', remoteHostId: 'awb' });
    emit(requestId, 0);
    await vi.advanceTimersByTimeAsync(600);
    const first = active()[0];
    expect(first).toMatchObject({ variant: 'loading', duration: 0 });
    expect(first.message).toBe(messages.chat.remoteFile.fetching);
    await vi.advanceTimersByTimeAsync(400);
    emit(requestId, 2048);
    expect(active()[0]).toMatchObject({ id: first.id, message: 'Downloading… 50% · 2.0 KB/s' });
    result.resolve(success);
    await pending;
    expect(active()).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it('isolates concurrent requests for the same path from an AWB and an SSH project', async () => {
    const a = deferred<typeof success>();
    const b = deferred<typeof success>();
    chatFetch.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = fetchChatFileWithToasts(origin, workdir, absPath);
    const second = fetchChatFileWithToasts(
      { kind: 'ssh', remoteHostId: 'awb' },
      'ssh://web-1/srv/app',
      absPath,
    );
    const idA = chatFetch.mock.calls[0][0].requestId;
    const idB = chatFetch.mock.calls[1][0].requestId;
    expect(idA).not.toBe(idB);
    emit(idA, 1024);
    emit(idB, 3072);
    emit('unrelated', 4096);
    await vi.advanceTimersByTimeAsync(600);
    expect(
      active()
        .map((item) => item.message)
        .sort(),
    ).toEqual(['Downloading… 25% · —', 'Downloading… 75% · —']);
    a.resolve(success);
    b.resolve(success);
    await Promise.all([first, second]);
  });

  it('clears the spinner and listener after an IPC failure', async () => {
    const result = deferred<typeof success>();
    chatFetch.mockReturnValue(result.promise);
    const pending = fetchChatFileWithToasts(origin, workdir, absPath);
    await vi.advanceTimersByTimeAsync(600);
    result.reject(new Error('offline'));
    await expect(pending).resolves.toBeNull();
    expect(active()).toHaveLength(1);
    expect(active()[0].variant).toBe('error');
    expect(listeners.size).toBe(0);
  });

  it('keeps more than three downloads visible and cancels only the selected request', async () => {
    const results = Array.from({ length: 4 }, () => deferred<typeof success>());
    results.forEach((result) => chatFetch.mockReturnValueOnce(result.promise));
    const pending = results.map((_, index) =>
      fetchChatFileWithToasts(origin, workdir, `${workdir}/${index}.zip`),
    );
    await vi.advanceTimersByTimeAsync(600);
    const shown = getFileTransferToasts();
    expect(shown.map((item) => item.name)).toEqual(['0.zip', '1.zip', '2.zip', '3.zip']);
    expect(getToastSnapshot().filter((item) => !item.exiting)).toEqual([]);
    const cancelled = shown[1];
    cancelled.action!.onClick();
    cancelled.action!.onClick();
    expect(chatCancel).toHaveBeenCalledExactlyOnceWith(cancelled.id);
    emit(cancelled.id, 4096);
    emit(shown[3].id, 3072);
    expect(getFileTransferToasts().map((item) => item.name)).toEqual(['0.zip', '2.zip', '3.zip']);
    expect(getFileTransferToasts()[2].message).toContain('75%');
    results.forEach((result) => result.resolve(success));
    expect(await Promise.all(pending)).toEqual([
      success.cachePath,
      null,
      success.cachePath,
      success.cachePath,
    ]);
    expect(getFileTransferToasts()).toEqual([]);
    expect(listeners.size).toBe(0);
    // An old button reference cannot cancel a completed or later request.
    shown[0].action!.onClick();
    expect(chatCancel).toHaveBeenCalledTimes(1);
  });

  it('keeps stale-copy warnings separate from loading', async () => {
    chatFetch.mockResolvedValue({ ...success, stale: true });
    await fetchChatFileWithToasts(origin, workdir, absPath);
    expect(active()[0]).toMatchObject({
      variant: 'warning',
      message: messages.chat.remoteFile.staleCopy,
    });
  });

  it('cancels a fetch from the progress toast without a failure toast or follow-up action', async () => {
    const result = deferred<{ ok: false; code: 'FETCH_FAILED' }>();
    chatFetch.mockReturnValue(result.promise);
    const pending = fetchChatFileWithToasts(origin, workdir, absPath);
    const { requestId } = chatFetch.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(600);
    expect(active()[0].action?.label).toBe(messages.chat.remoteFile.cancelTransfer);
    active()[0].action!.onClick();
    expect(chatCancel).toHaveBeenCalledWith(requestId);
    result.resolve({ ok: false, code: 'FETCH_FAILED' });
    await expect(pending).resolves.toBeNull();
    expect(active().filter((item) => item.variant === 'error')).toEqual([]);
    expect(listeners.size).toBe(0);
  });
});
