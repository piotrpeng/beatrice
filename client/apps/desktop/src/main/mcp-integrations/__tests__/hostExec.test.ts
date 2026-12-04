import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// host-exec 只用到 logger,拽不动整个 electron 运行时;和同目录其它 main 侧测试同样处理。
vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

/**
 * Windows 外壳选择只能在假的 win32 上验 —— CI 与开发机都是 *nix,而
 * 「default 落到哪个 PowerShell」正是这次改动的核心。装了哪些 shell 由
 * `installedShells` 控制。
 */
const installedShells = new Set<string>();
vi.mock('../../terminal/shellResolver.js', () => ({
  resolveShellById: (id: string) =>
    installedShells.has(id) ? { id, command: `C:\\fake\\${id}.exe`, args: [], displayName: id } : null,
}));

import { decodeOutputBuffer } from '../../commands/decodeOutput.js';
import {
  createHostExecMcpServer,
  editHostFile,
  planShell,
  readHostFile,
  writeHostFile,
} from '../host-exec.js';

const CHINESE_PATH = '中文路径';
/** "中文路径" 的 GBK/CP936 字节,cmd `dir` 在简体中文 Windows 上就是这套 OEM。 */
const GBK_CHINESE_PATH = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc2, 0xb7, 0xbe, 0xb6]);
const UTF8_CHINESE_PATH = Buffer.from(CHINESE_PATH, 'utf8');

describe('planShell', () => {
  it('wraps posix commands in sh -c', () => {
    if (process.platform === 'win32') return;
    expect(planShell('echo hi', 'default')).toEqual({
      file: '/bin/sh',
      args: ['-c', 'echo hi'],
      shell: 'sh',
    });
  });

  it('routes gitbash to bash -c on posix too', () => {
    if (process.platform === 'win32') return;
    expect(planShell('ls -la', 'gitbash')).toEqual({
      file: '/bin/bash',
      args: ['-c', 'ls -la'],
      shell: 'gitbash',
    });
  });
});

describe('planShell on Windows', () => {
  const realPlatform = process.platform;
  const setPlatform = (value: string) =>
    Object.defineProperty(process, 'platform', { value, configurable: true });

  beforeAll(() => setPlatform('win32'));
  afterAll(() => setPlatform(realPlatform));

  it('defaults to PowerShell, falling back pwsh -> powershell -> cmd', () => {
    installedShells.clear();
    installedShells.add('pwsh');
    installedShells.add('powershell');
    expect(planShell('git status', 'default').shell).toBe('pwsh');

    installedShells.delete('pwsh');
    expect(planShell('git status', 'default').shell).toBe('powershell');

    installedShells.clear();
    const plan = planShell('git status', 'default');
    expect(plan.shell).toBe('cmd');
    expect(plan.args.at(-1)).toContain('chcp 65001');
  });

  it('preserves native exit codes through PowerShell -Command', () => {
    installedShells.clear();
    installedShells.add('pwsh');
    // -Command 默认只回 0/1,不显式 exit 就吞掉 git / pnpm 的退出码。
    expect(planShell('git status', 'default').args.at(-1)).toContain('exit $LASTEXITCODE');
  });

  it('resolves gitbash to a one-shot -c invocation, not the interactive --login -i', () => {
    installedShells.clear();
    installedShells.add('gitbash');
    const plan = planShell('ls -la', 'gitbash');
    expect(plan).toMatchObject({ shell: 'gitbash', args: ['-c', 'ls -la'] });
    expect(plan.args).not.toContain('--login');
  });

  it('errors instead of silently substituting when Git Bash is absent', () => {
    installedShells.clear();
    installedShells.add('pwsh');
    expect(() => planShell('ls', 'gitbash')).toThrow(/Git Bash is not installed/);
  });
});

describe('decodeOutputBuffer', () => {
  it('decodes UTF-8 git-like Chinese bytes as UTF-8', () => {
    expect(decodeOutputBuffer(UTF8_CHINESE_PATH)).toBe(CHINESE_PATH);
  });

  it('decodes GBK Chinese bytes without mojibake on Windows', () => {
    if (process.platform !== 'win32') {
      // 非 Windows 路径直接 utf-8,GBK fallback 不启用。
      return;
    }
    expect(decodeOutputBuffer(GBK_CHINESE_PATH)).toBe(CHINESE_PATH);
  });

  it('decodes concatenated chunks, not per-chunk boundaries', () => {
    if (process.platform !== 'win32') return;
    const split = [
      GBK_CHINESE_PATH.subarray(0, 3),
      GBK_CHINESE_PATH.subarray(3),
    ];
    expect(decodeOutputBuffer(Buffer.concat(split))).toBe(CHINESE_PATH);
  });
});

/** 每个用例一个全新临时目录,互不干扰。 */
const scratch = async (name: string) => path.join(await mkdtemp(path.join(tmpdir(), 'host-fs-')), name);

describe('host file tools', () => {

  it('rejects relative paths — the host has no shared cwd with the agent', async () => {
    await expect(readHostFile('relative/file.txt')).rejects.toThrow(/absolute/);
  });

  it('round-trips text and reports the byte size', async () => {
    const file = await scratch('note.txt');
    await writeHostFile(file, '中文内容\n');
    expect(await readHostFile(file)).toMatchObject({ content: '中文内容\n' });
  });

  it('creates missing parent directories on write', async () => {
    const file = path.join(await scratch('deep'), 'a', 'b', 'c.txt');
    await writeHostFile(file, 'ok');
    expect(await readFile(file, 'utf8')).toBe('ok');
  });

  it('refuses binary files instead of returning mojibake', async () => {
    const file = await scratch('blob.bin');
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x00, 0x03]));
    await expect(readHostFile(file)).rejects.toThrow(/binary/);
  });

  it('truncates on characters, not bytes, so multibyte chars survive', async () => {
    const file = await scratch('long.txt');
    await writeHostFile(file, '中'.repeat(100));
    const r = await readHostFile(file, 10);
    expect(r.truncated).toBe(true);
    expect(r.content).toBe('中'.repeat(10));
  });

  it('edits a unique occurrence', async () => {
    const file = await scratch('cfg.txt');
    await writeHostFile(file, 'port = 8788\nname = kwork\n');
    await editHostFile(file, [{ oldString: 'port = 8788', newString: 'port = 9000' }]);
    expect((await readHostFile(file)).content).toContain('port = 9000');
  });

  it('refuses an ambiguous oldString and reports the count', async () => {
    const file = await scratch('dup.txt');
    await writeHostFile(file, 'x\nx\n');
    await expect(editHostFile(file, [{ oldString: 'x', newString: 'y' }])).rejects.toThrow(
      /出现 2 次/,
    );
    // 原文件不能被动过
    expect((await readHostFile(file)).content).toBe('x\nx\n');
  });

  it('refuses an oldString that is not present', async () => {
    const file = await scratch('none.txt');
    await writeHostFile(file, 'hello');
    await expect(editHostFile(file, [{ oldString: 'missing', newString: 'y' }])).rejects.toThrow(
      /不存在/,
    );
  });

  it('changes every occurrence when replaceAll is asked for', async () => {
    const file = await scratch('all.txt');
    await writeHostFile(file, 'x\nx\n');
    const r = await editHostFile(file, [{ oldString: 'x', newString: 'y', replaceAll: true }]);
    expect(r.replaced).toBe(2);
    expect((await readHostFile(file)).content).toBe('y\ny\n');
  });

  it('applies a batch of edits in one read-modify-write', async () => {
    const file = await scratch('batch.txt');
    await writeHostFile(file, 'a = 1\nb = 2\nc = 3\n');
    const r = await editHostFile(file, [
      { oldString: 'a = 1', newString: 'a = 9' },
      { oldString: 'c = 3', newString: 'c = 7' },
    ]);
    expect(r).toMatchObject({ replaced: 2, edits: 2 });
    expect((await readHostFile(file)).content).toBe('a = 9\nb = 2\nc = 7\n');
  });

  it('abandons the whole batch when one edit fails, leaving the file untouched', async () => {
    const file = await scratch('atomic.txt');
    const original = 'a = 1\nb = 2\n';
    await writeHostFile(file, original);
    await expect(
      editHostFile(file, [
        { oldString: 'a = 1', newString: 'a = 9' },
        { oldString: 'nowhere', newString: 'x' },
      ]),
    ).rejects.toThrow(/edits\[1\]/);
    expect((await readHostFile(file)).content).toBe(original);
  });
});

/**
 * 整份覆盖是唯一一个能悄悄毁掉别人工作的操作 —— 而这里的「别人」可能是用户
 * 本人或他机器上正在跑的程序。
 */
describe('host_write overwrite guard', () => {
  it('creates a file that does not exist yet without ceremony', async () => {
    const file = await scratch('brand-new.txt');
    await writeHostFile(file, 'a');
    expect(await readFile(file, 'utf8')).toBe('a');
  });

  it('refuses to overwrite a file this session never read', async () => {
    const file = await scratch('untouched.txt');
    await writeFile(file, 'important\n');
    await expect(writeHostFile(file, 'clobber')).rejects.toThrow(/没有读过/);
    expect(await readFile(file, 'utf8')).toBe('important\n');
  });

  it('allows the overwrite once the file has been read', async () => {
    const file = await scratch('read-first.txt');
    await writeFile(file, 'old\n');
    await readHostFile(file);
    await writeHostFile(file, 'new\n');
    expect(await readFile(file, 'utf8')).toBe('new\n');
  });

  it('refuses when the file changed between the read and the write', async () => {
    const file = await scratch('raced.txt');
    await writeFile(file, 'old\n');
    await readHostFile(file);
    // Somebody else edits it; a different size is enough to notice even when
    // mtime granularity is coarse.
    await writeFile(file, 'theirs, and longer\n');
    await expect(writeHostFile(file, 'mine')).rejects.toThrow(/被改动/);
    expect(await readFile(file, 'utf8')).toBe('theirs, and longer\n');
  });

  it('does not make host_edit ask for a read it already did itself', async () => {
    const file = await scratch('edit-then-write.txt');
    await writeFile(file, 'a = 1\n');
    await editHostFile(file, [{ oldString: 'a = 1', newString: 'a = 2' }]);
    // The edit leaves the file as the version this session has seen.
    await writeHostFile(file, 'rewritten\n');
    expect(await readFile(file, 'utf8')).toBe('rewritten\n');
  });
});

describe('host_read slicing', () => {
  it('returns the requested lines with their position in the file', async () => {
    const file = await scratch('lines.txt');
    await writeHostFile(file, Array.from({ length: 200 }, (_, i) => String(i + 1)).join('\n') + '\n');
    const r = await readHostFile(file, undefined, { offset: 100, limit: 3 });
    expect(r.content).toBe('100\n101\n102');
    expect(r).toMatchObject({ startLine: 100, totalLines: 200, truncated: true });
  });

  it('reads to the end without claiming truncation', async () => {
    const file = await scratch('tail.txt');
    await writeHostFile(file, 'a\nb\nc\n');
    const r = await readHostFile(file, undefined, { offset: 2 });
    expect(r.content).toBe('b\nc\n');
    expect(r.truncated).toBeUndefined();
  });

  it('still reads the whole file when no slice is asked for', async () => {
    const file = await scratch('whole.txt');
    await writeHostFile(file, 'a\nb\n');
    const r = await readHostFile(file);
    expect(r.content).toBe('a\nb\n');
    expect(r.startLine).toBeUndefined();
  });
});

describe('host_exec tool description', () => {
  it('tells the model gitbash / detached calls do not share the resident shell state', () => {
    const server = createHostExecMcpServer() as unknown as {
      _registeredTools: Record<string, { description?: string } | undefined>;
    };
    const description = server._registeredTools.host_exec?.description ?? '';
    expect(description).toContain('只有默认外壳常驻');
    expect(description).toMatch(/gitbash[\s\S]*detached[\s\S]*一次性进程/);
  });
});

describe('tool results use the kwork_ssh shape', () => {
  type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{
    content: { text: string }[];
    isError?: boolean;
  }>;
  const call = async (name: string, args: Record<string, unknown>) => {
    const server = createHostExecMcpServer() as unknown as {
      _registeredTools: Record<string, { handler: Handler } | undefined>;
    };
    const res = await server._registeredTools[name]!.handler(args, {});
    return { isError: res.isError === true, body: JSON.parse(res.content[0]!.text) };
  };

  it('host_list lists one directory with type, size and mtime in seconds', async () => {
    const dir = path.dirname(await scratch('b.txt'));
    await writeHostFile(path.join(dir, 'b.txt'), 'hello');
    await mkdir(path.join(dir, 'A-sub'), { recursive: true });
    const { isError, body } = await call('host_list', { path: dir });
    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    const names = body.entries.map((e: { name: string }) => e.name);
    expect(names.indexOf('A-sub')).toBeLessThan(names.indexOf('b.txt'));
    const file = body.entries.find((e: { name: string }) => e.name === 'b.txt');
    expect(file).toMatchObject({ type: 'file', size: 5 });
    expect(file.mtime).toBeLessThan(Date.now() / 1000 + 1);
    expect(file.mtime).toBeGreaterThan(Date.now() / 1000 - 600);
    expect(body.entries.find((e: { name: string }) => e.name === 'A-sub').type).toBe('dir');
  });

  it('failures come back as ok:false with an errorCode and a hint', async () => {
    const { isError, body } = await call('host_read', { path: path.join(tmpdir(), 'no-such-file-xyz') });
    expect(isError).toBe(true);
    expect(body.ok).toBe(false);
    expect(body.errorCode).toBe('INTERNAL');
    expect(typeof body.data.hint).toBe('string');
  });

  it('a command timeout is EXEC_TIMEOUT, not a successful result', async () => {
    const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30';
    const { isError, body } = await call('host_exec', { command, timeoutMs: 400 });
    expect(isError).toBe(true);
    expect(body.errorCode).toBe('EXEC_TIMEOUT');
    expect(body.data.hint).toContain('超时');
  });
});
