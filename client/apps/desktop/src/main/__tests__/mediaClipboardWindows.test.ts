import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import {
  CLIPBOARD_WRITE_FAILED_MESSAGE,
  copyFileToClipboardWindowsWithRetry,
  decodePowerShellOutput,
} from '../mediaClipboardWindows.js';

vi.mock('../logger.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));

interface ScriptedExit {
  code: number | null;
  stderr?: string;
}

type FakeSpawn = Parameters<typeof copyFileToClipboardWindowsWithRetry>[1];

function makeFakeSpawn(script: ScriptedExit[]) {
  const commands: string[] = [];
  const spawn = vi.fn((_cmd: string, args?: readonly string[]) => {
    commands.push(args?.join(' ') ?? '');
    const step = script[Math.min(commands.length - 1, script.length - 1)];
    const proc = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
    proc.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (step.stderr !== undefined) {
        proc.stderr.emit('data', Buffer.from(step.stderr));
      }
      proc.emit('exit', step.code);
    });
    return proc;
  });
  return { spawn: spawn as unknown as FakeSpawn, commands };
}

function makeErrorSpawn(err: Error) {
  const spawn = vi.fn(() => {
    const proc = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
    proc.stderr = new EventEmitter();
    queueMicrotask(() => proc.emit('error', err));
    return proc;
  });
  return { spawn: spawn as unknown as FakeSpawn };
}

describe('copyFileToClipboardWindowsWithRetry', () => {
  it('首次成功：只调一次 powershell，命令带 -LiteralPath 与单引号转义', async () => {
    const { spawn, commands } = makeFakeSpawn([{ code: 0 }]);
    await copyFileToClipboardWindowsWithRetry("C:\\r\\om an it's.png", spawn, []);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('-NoProfile');
    expect(commands[0]).toContain(
      `Set-Clipboard -LiteralPath 'C:\\r\\om an it''s.png'`,
    );
  });

  it('剪贴板被占用：非零退出按退避重试，中途成功即返回', async () => {
    const { spawn, commands } = makeFakeSpawn([
      { code: 1, stderr: 'Set-Clipboard : OpenClipboard failed' },
      { code: 1, stderr: 'Set-Clipboard : OpenClipboard failed' },
      { code: 0 },
    ]);
    await copyFileToClipboardWindowsWithRetry('C:\\a.png', spawn, [0, 0]);
    expect(commands).toHaveLength(3);
  });

  it('重试耗尽：抛人话文案而不是 PowerShell 原始 stderr', async () => {
    const raw = 'Set-Clipboard : \uBCF4\uC870 \uB77C\uC778 \uBCC0\uD658';
    const { spawn, commands } = makeFakeSpawn([
      { code: 1, stderr: raw },
      { code: 1, stderr: raw },
      { code: 1, stderr: raw },
    ]);
    const err = await copyFileToClipboardWindowsWithRetry('C:\\a.png', spawn, [0, 0]).then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toBe(CLIPBOARD_WRITE_FAILED_MESSAGE);
    expect(err?.message).not.toContain(raw);
    expect(commands).toHaveLength(3);
  });

  it('spawn 自身失败（找不到 powershell）：立即原样抛出，不重试', async () => {
    const { spawn } = makeErrorSpawn(new Error('spawn ENOENT'));
    await expect(copyFileToClipboardWindowsWithRetry('C:\\a.png', spawn, [0, 0])).rejects.toThrow(
      'spawn ENOENT',
    );
  });
});

describe('decodePowerShellOutput', () => {
  it('GBK 字节解成可读中文（中文 Windows OEM 码页）', () => {
    // 「剪贴板」的 GBK 编码
    expect(decodePowerShellOutput(Buffer.from([0xbc, 0xf4, 0xcc, 0xf9, 0xb0, 0xe5]))).toBe(
      '剪贴板',
    );
  });

  it('ASCII 原样通过', () => {
    expect(decodePowerShellOutput(Buffer.from('OpenClipboard failed'))).toBe(
      'OpenClipboard failed',
    );
  });
});
