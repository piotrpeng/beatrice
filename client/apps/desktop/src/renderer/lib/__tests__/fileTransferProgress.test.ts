// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { observeFileTransferProgress } from '../fileTransferProgress';

type Listener = (e: { workdir: string; relPath: string; received: number; total: number; requestId?: string }) => void;

afterEach(() => vi.unstubAllGlobals());

it('only delivers progress for its own request and stops after dispose', () => {
  let listener!: Listener;
  const unsubscribe = vi.fn();
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      onTransferProgress: (cb: Listener) => {
        listener = cb;
        return unsubscribe;
      },
    },
  });
  const onProgress = vi.fn();
  const progress = observeFileTransferProgress(onProgress);
  const base = { workdir: '/w', relPath: 'big.log', total: 10 };
  // 同一路径的另一份取回(侧栏和聊天预览并发)不串线。
  listener({ ...base, received: 3, requestId: 'someone-else' });
  listener({ ...base, received: 4 });
  listener({ ...base, received: 5, requestId: progress.requestId });
  expect(onProgress.mock.calls).toEqual([[{ ...base, received: 5, requestId: progress.requestId }]]);
  progress.dispose();
  progress.dispose();
  listener({ ...base, received: 6, requestId: progress.requestId });
  expect(onProgress).toHaveBeenCalledTimes(1);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
