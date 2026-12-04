import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '0.0.0-test', getPath: () => '' },
}));

import { initLogger, listSessionCcDebugFiles, resolveSessionCcDebugFile } from '../logger';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-debug-files-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('per-session cc-debug raw 文件登记', () => {
  it('只登记被交给 cc 子进程的会话文件，历史 session 目录不会进入 tailer 的轮询集合', () => {
    initLogger({ logDir: dir, isDev: false });
    const historic = path.join(dir, 'sessions', 'old-session');
    fs.mkdirSync(historic, { recursive: true });

    const file = resolveSessionCcDebugFile('live-session');

    expect(file).toBe(path.join(dir, 'sessions', 'live-session', 'cc-debug.raw.log'));
    expect([...listSessionCcDebugFiles()]).toEqual([[file, 'live-session']]);
  });
});
