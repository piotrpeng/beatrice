/**
 * Remote fs round-trip budget.
 *
 * The point of these tests is not that the functions return the right shape —
 * it is that they cost the right number of network round trips. A remote file
 * tree that stats every entry, or walks a subtree directory by directory, is
 * unusable over anything but a LAN, and that regression is invisible in a
 * shape-only test.
 */

import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { Client } from 'ssh2';

import { SshPool } from '../src/ssh2/pool.js';
import {
  GREP_TIMEOUT_MS,
  TREE_IGNORE_DIRS,
  TREE_TIMEOUT_MS,
  buildGlobCommand,
  buildTreeCommand,
  deleteEntry,
  glob,
  globToRegExp,
  grep,
  joinRemoteHome,
  listDir,
  readFile,
  readFileChunk,
  renameEntry,
  tree,
  writeFile,
} from '../src/ssh2/remotefs.js';
import type { HostEntry } from '../src/hoststore.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

interface Counters {
  exec: number;
  sftp: number;
  readdir: number;
  stat: number;
  /** Commands run on the internal persistent shell (the fast path). */
  shellRuns: number;
  commands: string[];
}

/**
 * ssh2 Client stand-in for the internal-command path.
 *
 * Internal commands (`tree`, `grep`, `mkdirp`, `resolveRemotePath`, read/write,
 * the caps probe) all ride the pool's internal persistent shell now, so this
 * fake speaks the same framing contract as command-shell.test.ts: it answers
 * the `echo "$SHELL"` probe, hands back one long-lived shell stream, and replies
 * to each written block with the marker carrying its exit code. Each command's
 * script (the text inside `sh -c '<script>'`) is recorded, unwrapped, in
 * `counters.commands` — that is what the tool actually built.
 *
 * A command that no longer fits on an idle shell would fall back to a real
 * one-off channel; nothing in these tests is concurrent, so that path is only
 * here so an accidental fallback shows up as `counters.exec` instead of a hang.
 */
function makeFakeClient(
  counters: Counters,
  opts: { stdout?: string; entries?: unknown[]; statModes?: Record<string, number> },
) {
  const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
  client.end = () => {
    client.emit('close');
  };
  const shell = makeInternalShell(counters, opts.stdout ?? '');
  client.exec = (command: string, _o: unknown, cb: (err: null, stream: unknown) => void) => {
    if (command === 'echo "$SHELL"') {
      cb(null, fakeShellProbe());
      return;
    }
    if (command === 'bash --login') {
      cb(null, shell);
      return;
    }
    // A dedicated exec channel — the busy-fallback path. Counting it here makes
    // an unexpected fallback visible rather than silently absorbed.
    counters.exec += 1;
    counters.commands.push(command);
    const stream = new EventEmitter() as EventEmitter & Record<string, unknown>;
    stream.stderr = new EventEmitter();
    stream.write = () => true;
    stream.end = () => {};
    cb(null, stream);
    setImmediate(() => {
      if (opts.stdout) stream.emit('data', Buffer.from(opts.stdout, 'utf8'));
      stream.emit('close', 0);
    });
  };
  client.sftp = (cb: (err: null, sftp: unknown) => void) => {
    counters.sftp += 1;
    const sftp = new EventEmitter() as EventEmitter & Record<string, unknown>;
    sftp.readdir = (_path: string, done: (err: null, list: unknown) => void) => {
      counters.readdir += 1;
      done(null, opts.entries ?? []);
    };
    // `stat` follows the link (that is the point); `lstat` does not. A path in
    // statModes answers with that mode — the harness for "this symlink points
    // at a directory/file"; unknown paths fail as a broken link.
    const targetStat = (p: string, done: (err: unknown, st: unknown) => void) => {
      counters.stat += 1;
      const mode = opts.statModes?.[p];
      if (mode === undefined) {
        done(new Error(`ENOENT: ${p}`), undefined);
        return;
      }
      done(null, { mode, size: 0, mtime: 0 });
    };
    const lstatFor = (_p: string, done: (err: null, st: unknown) => void) => {
      counters.stat += 1;
      done(null, { mode: 0o100644, size: 0, mtime: 0 });
    };
    sftp.stat = targetStat;
    sftp.lstat = lstatFor;
    cb(null, sftp);
  };
  return client as unknown as Client;
}

/** Pull the script back out of a written `sh -c '<script>'` block. */
function unwrapWrittenScript(block: string): string | null {
  const line = /^sh -c (.*)$/m.exec(block);
  if (!line) return null;
  const quoted = line[1].trim();
  if (!quoted.startsWith("'") || !quoted.endsWith("'")) return quoted;
  return quoted.slice(1, -1).replace(/'\\''/g, "'");
}

/**
 * The internal persistent shell: records each command's script and answers with
 * the canned stdout plus the exit-code marker. The priming `:` has no `sh -c`
 * wrapper, so it is answered with the marker alone (its output is discarded).
 */
function makeInternalShell(
  counters: Counters,
  cannedStdout: string,
  exitCode = 0,
): EventEmitter & {
  stderr: EventEmitter;
  write: (data: string) => void;
} {
  const stream = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    write: (data: string) => void;
  };
  stream.stderr = new EventEmitter();
  stream.write = (data: string) => {
    const id = SHELL_MARKER.exec(data)?.[0];
    if (!id) return;
    const script = unwrapWrittenScript(data);
    const isCommand = script !== null;
    if (isCommand) {
      counters.shellRuns += 1;
      counters.commands.push(script);
    }
    queueMicrotask(() => {
      if (isCommand && cannedStdout) stream.emit('data', Buffer.from(cannedStdout, 'utf8'));
      stream.emit('data', Buffer.from(`\n${id}${isCommand ? exitCode : 0}\n`));
      stream.stderr.emit('data', Buffer.from(`\n${id}\n`));
    });
  };
  return stream;
}

function poolWith(
  counters: Counters,
  opts: { stdout?: string; entries?: unknown[]; statModes?: Record<string, number> },
) {
  return new SshPool({
    home: '/home/op',
    connect: async () => makeFakeClient(counters, opts),
  });
}

function newCounters(): Counters {
  return { exec: 0, sftp: 0, readdir: 0, stat: 0, shellRuns: 0, commands: [] };
}

/**
 * `pool.exec` wraps every script in `sh -c '<script>'` so a non-POSIX account
 * shell (tcsh/csh/fish) cannot reparse it — see `withPosixShell` in
 * ssh2/connect.ts. These tests assert on the script the tool builds, so undo
 * just that outer wrap; the inner text is what a POSIX shell actually runs.
 */
function innerScript(command: string): string {
  const prefix = "sh -c '";
  if (!command.startsWith(prefix) || !command.endsWith("'")) return command;
  return command.slice(prefix.length, -1).replace(/'\\''/g, "'");
}

describe('buildTreeCommand', () => {
  it('walks the tree remotely in a single command', () => {
    const cmd = buildTreeCommand('/srv/app', 5, 100);
    expect(cmd).toContain("cd '/srv/app'");
    expect(cmd).toContain('-maxdepth 5');
    expect(cmd).toContain('head -n 100');
    // Two find passes (dirs, then files) — but still one command.
    expect(cmd.match(/find \./g)).toHaveLength(2);
  });

  it('prunes the heavy directories rather than walking into them', () => {
    const cmd = buildTreeCommand('/srv/app', 12, 2000);
    for (const dir of TREE_IGNORE_DIRS) expect(cmd).toContain(`-name '${dir}'`);
    expect(cmd).toContain('-prune');
  });

  it('hides dot-directories from the walk, except the ones a user browses into', () => {
    const cmd = buildTreeCommand('/srv/app', 5, 100);
    // Generic dot-entries (.env, .idea, ...) stay hidden from the walk.
    expect(cmd).toContain("-name '.*'");
    // Claude Code (`.claude`), Codex (`.codex`), and the cross-engine
    // `.agents/skills` directory (see maker-core/src/agents/codex/
    // customization-scanner.ts and maker-core/src/agents/pi/
    // customization-scanner.ts — both scan `{workingDir}/.agents/skills` as a
    // project-scope skill source) are real project content a user, or the
    // desktop's file picker / @ mention, needs to browse into for an SSH
    // project the same way they can for an AWB one. All three are carved out
    // of the dot-file prune; nothing else is.
    expect(cmd).toContain("! -name '.claude'");
    expect(cmd).toContain("! -name '.codex'");
    expect(cmd).toContain("! -name '.agents'");
  });

  it('quotes the directory so a path with spaces still works', () => {
    expect(buildTreeCommand('/srv/my app', 3, 10)).toContain("cd '/srv/my app'");
  });

  it('clamps a caller-supplied depth to at least one level', () => {
    expect(buildTreeCommand('/srv', 0, 10)).toContain('-maxdepth 1');
  });

  it('matches a bare glob by name, so it applies at every depth', () => {
    expect(buildTreeCommand('/srv', 5, 100, '*.ts')).toContain("-name '*.ts'");
  });

  it("drops `**/`, which find's -path would otherwise read as a required level", () => {
    // `src/**/*.ts` has to reach src/a.ts as well as src/deep/c.ts. In fnmatch
    // `*` already crosses `/`, so keeping `**/` would demand one directory.
    const cmd = buildTreeCommand('/srv', 5, 100, 'src/**/*.ts');
    expect(cmd).toContain("-path './src/*.ts'");
    expect(cmd).not.toContain('**');
  });

  it('leaves directories unfiltered so matched files keep their parents', () => {
    const [dirPass, filePass] = buildTreeCommand('/srv', 5, 100, '*.ts').split(
      '---kwork-ssh-files---',
    );
    expect(dirPass).not.toContain("-name '*.ts'");
    expect(filePass).toContain("-name '*.ts'");
  });
});

describe('tree', () => {
  const OUTPUT = ['.', './src', './src/api', '---kwork-ssh-files---', './README.md', './src/api/index.ts', ''].join(
    '\n',
  );

  it('costs exactly one internal-shell command, not a fresh exec channel', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: OUTPUT });

    await tree(pool, HOST, '/srv/app');

    // The whole walk rides the internal persistent shell — no dedicated
    // channel (~128ms of session setup) per expansion.
    expect(counters.shellRuns).toBe(1);
    expect(counters.exec).toBe(0);
    expect(counters.readdir).toBe(0);
    expect(counters.stat).toBe(0);
    pool.closeAll();
  });

  it('splits directories from files and drops the `.` root', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: OUTPUT });

    const result = await tree(pool, HOST, '/srv/app');

    expect(result.items).toEqual([
      { name: 'README.md', type: 'file', relPath: 'README.md' },
      { name: 'src', type: 'dir', relPath: 'src' },
      { name: 'api', type: 'dir', relPath: 'src/api' },
      { name: 'index.ts', type: 'file', relPath: 'src/api/index.ts' },
    ]);
    expect(result.truncated).toBe(false);
    pool.closeAll();
  });

  it('reports truncation once the cap is reached', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: OUTPUT });

    const result = await tree(pool, HOST, '/srv/app', { cap: 2 });

    expect(result.items).toHaveLength(2);
    expect(result.truncated).toBe(true);
    pool.closeAll();
  });

  it('rejects a relative path instead of guessing a base directory', async () => {
    const pool = poolWith(newCounters(), { stdout: OUTPUT });
    await expect(tree(pool, HOST, 'srv/app')).rejects.toThrow(/must be absolute/);
    pool.closeAll();
  });
});

describe('listDir', () => {
  const ENTRIES = [
    { filename: 'src', attrs: { mode: 0o040755, size: 4096, mtime: 10 } },
    { filename: 'README.md', attrs: { mode: 0o100644, size: 120, mtime: 20 } },
    { filename: 'link', attrs: { mode: 0o120777, size: 8, mtime: 30 } },
  ];

  it('costs one readdir plus one follow-up stat per symlink, never per entry', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { entries: ENTRIES });

    await listDir(pool, HOST, '/srv/app');

    expect(counters.readdir).toBe(1);
    // The N+1 that would make a remote tree unusable must not come back: the
    // only per-entry stat is the symlink follow-up (ENTRIES has exactly one).
    expect(counters.stat).toBe(1);
    pool.closeAll();
  });

  it('opens one SFTP session and reuses it across listings', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { entries: ENTRIES });

    await listDir(pool, HOST, '/srv/app');
    await listDir(pool, HOST, '/srv/app/src');
    await listDir(pool, HOST, '/srv/app/docs');

    expect(counters.sftp).toBe(1);
    expect(counters.readdir).toBe(3);
    pool.closeAll();
  });

  it('reports a symlink as the type of its target, and a broken one as link', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, {
      entries: ENTRIES,
      // `link` points at a directory; nothing else resolves.
      statModes: { '/srv/app/link': 0o040755 },
    });

    const { entries } = await listDir(pool, HOST, '/srv/app');

    expect(entries.map((e) => [e.name, e.type])).toEqual([
      ['link', 'dir'],
      ['README.md', 'file'],
      ['src', 'dir'],
    ]);
    pool.closeAll();
  });

  it('keeps `link` when the symlink target cannot be resolved', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { entries: ENTRIES });

    const { entries } = await listDir(pool, HOST, '/srv/app');

    expect(entries.map((e) => [e.name, e.type])).toEqual([
      ['link', 'link'],
      ['README.md', 'file'],
      ['src', 'dir'],
    ]);
    pool.closeAll();
  });

  it('expands ~ to remote $HOME before readdir', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: '/home/deploy', entries: ENTRIES });

    const result = await listDir(pool, HOST, '~');

    expect(result.path).toBe('/home/deploy');
    expect(counters.shellRuns).toBe(1);
    expect(counters.readdir).toBe(1);
    pool.closeAll();
  });

  it('still rejects a relative path that is not a home shortcut', async () => {
    const pool = poolWith(newCounters(), { entries: ENTRIES });
    await expect(listDir(pool, HOST, 'srv/app')).rejects.toThrow(/must be absolute/);
    pool.closeAll();
  });
});

describe('joinRemoteHome', () => {
  it('maps ~ and empty onto the remote home', () => {
    expect(joinRemoteHome('/home/deploy', '~')).toBe('/home/deploy');
    expect(joinRemoteHome('/home/deploy/', '')).toBe('/home/deploy');
    expect(joinRemoteHome('/home/deploy', '~/src')).toBe('/home/deploy/src');
  });
});

describe('grep', () => {
  it('uses the remote ripgrep when it reports one', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'RG\n./a.ts:3:hit\n' });

    const result = await grep(pool, HOST, '/srv/app', 'hit');

    expect(result.tool).toBe('rg');
    expect(result.matches).toEqual(['./a.ts:3:hit']);
    expect(counters.shellRuns).toBe(1);
    pool.closeAll();
  });

  it('falls back to grep on hosts without ripgrep', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'GREP\n./a.ts:3:hit\n' });

    const result = await grep(pool, HOST, '/srv/app', 'hit');

    expect(result.tool).toBe('grep');
    expect(counters.commands[0]).toContain('command -v rg');
    pool.closeAll();
  });

  it('passes the pattern as a quoted argument, not as shell syntax', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'GREP\n' });

    await grep(pool, HOST, '/srv/app', '; rm -rf /');

    expect(innerScript(counters.commands[0])).toContain("-e '; rm -rf /'");
    pool.closeAll();
  });

  it('translates the local Grep tool options into flags both tools accept', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'RG\n' });

    await grep(pool, HOST, '/srv/app', 'hit', {
      caseInsensitive: true,
      fixedStrings: true,
      before: 2,
      after: 3,
      glob: '*.ts',
    });

    const cmd = innerScript(counters.commands[0]);
    expect(cmd).toContain('-i');
    expect(cmd).toContain('-F');
    expect(cmd).toContain('-B 2');
    expect(cmd).toContain('-A 3');
    // Same intent, different spelling per tool.
    expect(cmd).toContain("--glob '*.ts'");
    expect(cmd).toContain("--include='*.ts'");
    pool.closeAll();
  });

  it('makes rg skip the same heavy dirs grep excludes', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'RG\n' });

    await grep(pool, HOST, '/srv/app', 'hit', { glob: '*.ts' });

    const cmd = innerScript(counters.commands[0]);
    const rgPart = cmd.slice(cmd.indexOf('rg --no-heading'), cmd.indexOf('else'));
    expect(rgPart).toContain("--glob '!node_modules/'");
    expect(rgPart).toContain("--glob '!.git/'");
    // The caller's glob comes after the excludes so it can still override them.
    expect(rgPart.indexOf("--glob '*.ts'")).toBeGreaterThan(rgPart.indexOf("--glob '!node_modules/'"));
    pool.closeAll();
  });

  it('drops context lines outside content mode, where they mean nothing', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'RG\n' });

    await grep(pool, HOST, '/srv/app', 'hit', {
      outputMode: 'files_with_matches',
      before: 5,
      after: 5,
    });

    expect(counters.commands[0]).toContain('-l');
    expect(counters.commands[0]).not.toContain('-B ');
    expect(counters.commands[0]).not.toContain('-A ');
    pool.closeAll();
  });

  it('hides the zero-match lines `grep -c` prints but `rg -c` does not', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'GREP\n./a.ts:2\n' });

    const result = await grep(pool, HOST, '/srv/app', 'hit', { outputMode: 'count' });

    expect(innerScript(counters.commands[0])).toContain("grep -v ':0$'");
    expect(result.outputMode).toBe('count');
    pool.closeAll();
  });
});

/**
 * `readFile` goes through `pool.run()`'s persistent shell, not the
 * `client.sftp()` fakes above — it runs on the shared long-lived shell, the
 * same transport `getRemoteCaps` uses for its own dialect probe. This fake
 * mirrors command-shell.test.ts's `FakeShellStream` framing contract:
 * markers echoed back after scripted output, the shell's own priming `:`
 * answered first.
 */
const SHELL_MARKER = /__kwork_[a-z0-9]+__/;

class FakeShellStream extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  /**
   * Answer for each write in order. The first write is always the shell's
   * own priming `:`; `getRemoteCaps` then issues its own probe before a
   * caller's first real command, so one `readFile` call needs three entries
   * queued: prime, caps probe, then the read script itself.
   */
  script: Array<{ stdout?: string; rc?: number; splitAt?: number }> = [];

  write(data: string): void {
    this.writes.push(data);
    const id = SHELL_MARKER.exec(data)?.[0];
    if (!id) return;
    const step = this.script.length ? this.script.shift() : { rc: 0 };
    queueMicrotask(() => {
      if (step?.stdout) {
        if (step.splitAt !== undefined) {
          // Deliver the answer as two separate `data` events — simulates a
          // TCP chunk boundary landing inside the base64 payload, which must
          // be harmless (see the UTF-8 round-trip test below).
          this.emit('data', Buffer.from(step.stdout.slice(0, step.splitAt), 'utf8'));
          this.emit('data', Buffer.from(step.stdout.slice(step.splitAt), 'utf8'));
        } else {
          this.emit('data', Buffer.from(step.stdout, 'utf8'));
        }
      }
      this.emit('data', Buffer.from(`\n${id}${step?.rc ?? 0}\n`));
      this.stderr.emit('data', Buffer.from(`\n${id}\n`));
    });
  }
  end(): void {}
  destroy(): void {
    queueMicrotask(() => this.emit('close'));
  }
}

/**
 * `open()` execs `echo "$SHELL"` first to pick the login command (see
 * command-shell.ts's `resolveLoginCommand`) before it execs the real
 * persistent shell — answer that probe out of band so it never lands in
 * `stream.writes`/consumes a queued script entry.
 */
function fakeShellProbe(): EventEmitter & { stderr: EventEmitter } {
  const probe = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
  probe.stderr = new EventEmitter();
  queueMicrotask(() => {
    probe.emit('data', Buffer.from('/bin/bash\n'));
    probe.emit('close');
  });
  return probe;
}

/** ssh2 Client stand-in whose `exec()` hands back one scripted stream. */
function makeFakeShellClient(stream: FakeShellStream) {
  const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
  client.end = () => client.emit('close');
  client.exec = (
    command: string,
    _opts: unknown,
    cb: (err: Error | null, s: unknown) => void,
  ) => cb(null, command === 'echo "$SHELL"' ? fakeShellProbe() : stream);
  return client as unknown as Client;
}

function poolWithShell(stream: FakeShellStream): SshPool {
  return new SshPool({ home: '/home/op', connect: async () => makeFakeShellClient(stream) });
}

/** `GNU stat` dialect probe answer — every `readFile` test needs one queued. */
const GNU_PROBE = { stdout: 'GNU 1 2\n', rc: 0 };

describe('readFile', () => {
  it('reads plain content in exactly one command beyond the caps probe', async () => {
    const stream = new FakeShellStream();
    const content = 'hello world\n';
    const buf = Buffer.from(content, 'utf8');
    stream.script = [
      { rc: 0 }, // priming `:`
      GNU_PROBE, // getRemoteCaps' own probe
      { stdout: `OK ${buf.length} 1700000000\n${buf.toString('base64')}\n`, rc: 0 },
    ];
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/hello.txt');

    expect(result.content).toBe(content);
    expect(result.size).toBe(buf.length);
    expect(result.mtime).toBe(1700000000);
    expect(result.truncated).toBe(false);
    // prime + caps probe + exactly one read command — no extra round trips.
    expect(stream.writes).toHaveLength(3);
    pool.closeAll();
  });

  it('rejects a directory', async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, GNU_PROBE, { stdout: 'DIR\n', rc: 0 }];
    const pool = poolWithShell(stream);

    await expect(readFile(pool, HOST, '/srv/app')).rejects.toThrow(/is a directory/);
    pool.closeAll();
  });

  it('rejects a missing file with a clear message', async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, GNU_PROBE, { stdout: 'MISSING\n', rc: 0 }];
    const pool = poolWithShell(stream);

    await expect(readFile(pool, HOST, '/srv/app/gone.txt')).rejects.toThrow(/not found/);
    pool.closeAll();
  });

  it('reports NOSTAT and leaves the shared shell usable for the next command', async () => {
    const stream = new FakeShellStream();
    stream.script = [
      { rc: 0 },
      GNU_PROBE,
      { stdout: 'NOSTAT\n', rc: 0 },
      // A follow-up command on the SAME pool proves the shell is still
      // alive: the script dispatches DIR/MISSING/NOSTAT with plain if/elif
      // rather than `cmd || { …; exit 1; }` specifically so that no branch
      // ever runs a bare `exit` inside command-shell.ts's un-subshelled
      // `{ … }` group, which would otherwise kill the persistent shell.
      { stdout: 'still alive\n', rc: 0 },
    ];
    const pool = poolWithShell(stream);

    await expect(readFile(pool, HOST, '/srv/app/weird.txt')).rejects.toThrow(/could not stat/);

    const after = await pool.runInternal(HOST, 'echo still alive');
    expect(after.stdout).toBe('still alive\n');
    pool.closeAll();
  });

  it('refuses binary content instead of returning mangled text', async () => {
    const stream = new FakeShellStream();
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]);
    stream.script = [
      { rc: 0 },
      GNU_PROBE,
      { stdout: `OK ${buf.length} 1700000000\n${buf.toString('base64')}\n`, rc: 0 },
    ];
    const pool = poolWithShell(stream);

    await expect(readFile(pool, HOST, '/srv/app/logo.png')).rejects.toThrow(/BINARY_FILE:/);
    pool.closeAll();
  });

  it('truncates at the byte cap and returns no more than the cap', async () => {
    const stream = new FakeShellStream();
    // The real file is 1000 bytes, but a remote `head -c 10` only ever sends
    // the first 10 back — the fake mirrors that, independent of what `size`
    // the stat line itself reports.
    const capped = Buffer.from('0123456789', 'utf8');
    stream.script = [
      { rc: 0 },
      GNU_PROBE,
      { stdout: `OK 1000 1700000000\n${capped.toString('base64')}\n`, rc: 0 },
    ];
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/big.txt', { maxBytes: 10 });

    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(10);
    expect(result.content).toBe('0123456789');
    // The requested maxBytes actually reached the remote `head -c`.
    expect(stream.writes[2]).toContain('head -c 10');
    pool.closeAll();
  });

  it('slices by line with offset/limit, feeding the untouched post-processing block', async () => {
    const stream = new FakeShellStream();
    const content = 'line1\nline2\nline3\nline4\n';
    const buf = Buffer.from(content, 'utf8');
    stream.script = [
      { rc: 0 },
      GNU_PROBE,
      { stdout: `OK ${buf.length} 1700000000\n${buf.toString('base64')}\n`, rc: 0 },
    ];
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/multi.txt', { offset: 2, limit: 2 });

    expect(result.content).toBe('line2\nline3');
    expect(result.startLine).toBe(2);
    expect(result.totalLines).toBe(4);
    expect(result.truncated).toBe(true); // more lines exist past the slice
    pool.closeAll();
  });

  it('reads past the old 350KB shell ceiling, all the way to the tool cap', async () => {
    const stream = new FakeShellStream();
    // 500KB is past the removed `SHELL_READ_SAFE_BYTES` cap but inside the
    // tool's advertised 2MB, so on the shell transport it must come back whole
    // rather than silently truncated at 350KB.
    const content = 'x'.repeat(500 * 1024);
    const buf = Buffer.from(content, 'utf8');
    stream.script = [
      { rc: 0 },
      GNU_PROBE,
      { stdout: `OK ${buf.length} 1700000000\n${buf.toString('base64')}\n`, rc: 0 },
    ];
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/big.txt', { maxBytes: 500 * 1024 });

    expect(result.truncated).toBe(false);
    expect(result.content).toHaveLength(content.length);
    // The command asked for the whole file, not a reduced cap.
    expect(stream.writes[2]).toContain(`head -c ${500 * 1024}`);
    pool.closeAll();
  });

  it('budgets the read command its own stdout room instead of the 512KB default', async () => {
    const stream = new FakeShellStream();
    const content = 'y'.repeat(600 * 1024);
    const buf = Buffer.from(content, 'utf8');
    stream.script = [
      { rc: 0 },
      GNU_PROBE,
      { stdout: `OK ${buf.length} 1700000000\n${buf.toString('base64')}\n`, rc: 0 },
    ];
    const pool = poolWithShell(stream);

    // 600KB of content base64s to ~800KB, past the shell's default cap — if the
    // read did not raise its own budget it would come back flagged truncated.
    const result = await readFile(pool, HOST, '/srv/app/big.txt', { maxBytes: 1024 * 1024 });

    expect(result.truncated).toBe(false);
    expect(result.content).toHaveLength(content.length);
    pool.closeAll();
  });

  it('drops a multi-byte character the byte cap cut in half instead of emitting mojibake', async () => {
    const stream = new FakeShellStream();
    // A 9-byte file of three 3-byte characters, read with maxBytes 7: the
    // remote `head -c 7` cuts the third character one byte short, and decoding
    // that fragment verbatim would put a U+FFFD at the end of the content.
    const raw = Buffer.from('中文数据', 'utf8');
    const capped = raw.subarray(0, 7);
    stream.script = [
      { rc: 0 },
      GNU_PROBE,
      { stdout: `OK ${raw.length} 1700000000\n${capped.toString('base64')}\n`, rc: 0 },
    ];
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/utf8.txt', { maxBytes: 7 });

    expect(result.truncated).toBe(true);
    expect(result.content).toBe('中文');
    expect(result.content).not.toContain('\uFFFD');
    pool.closeAll();
  });

  it('keeps a NUL-free whole read byte-exact even when it ends on a multi-byte character', async () => {
    const stream = new FakeShellStream();
    // The same trailing cut, but the read was NOT capped: nothing may be
    // dropped, because the buffer is the whole file.
    const content = '中文数据';
    const raw = Buffer.from(content, 'utf8');
    stream.script = [
      { rc: 0 },
      GNU_PROBE,
      { stdout: `OK ${raw.length} 1700000000\n${raw.toString('base64')}\n`, rc: 0 },
    ];
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/utf8.txt');

    expect(result.truncated).toBe(false);
    expect(result.content).toBe(content);
    pool.closeAll();
  });

  it('round-trips multi-byte UTF-8 content even when the base64 blob is split mid-character across two TCP chunks', async () => {
    const content = 'hello 你好 world — 世界';
    const raw = Buffer.from(content, 'utf8');
    const b64 = raw.toString('base64');
    const header = `OK ${raw.length} 1700000000\n`;
    const full = `${header}${b64}\n`;

    // Locate "你" in the raw UTF-8 bytes, then the base64 quantum (4 chars
    // encode 3 bytes) that contains it, and split inside that quantum. Base64
    // is pure ASCII, so a split anywhere in it is harmless — this pins that
    // the payload survives a chunk boundary landing mid-quantum.
    const charOffset = raw.indexOf(Buffer.from('你', 'utf8'));
    const quantumStart = Math.floor(charOffset / 3) * 4;
    const splitAt = header.length + quantumStart + 2;

    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, GNU_PROBE, { stdout: full, rc: 0, splitAt }];
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/unicode.txt');

    expect(result.content).toBe(content);
    expect(result.size).toBe(raw.length);
    pool.closeAll();
  });
});

/**
 * Chunked binary read — the transport a file download rides on.
 *
 * The failure this guards is silent: SFTP may satisfy a read with fewer bytes
 * than asked for, and taking that first short read as the whole chunk corrupts
 * every download of a file bigger than one server-side packet.
 */
/**
 * A "remote" shell that really runs each framed command in local bash, so the
 * read script's own `head | base64` pipeline — line wraps included — is what
 * the transport sees. Output arrives in 64KB `data` events like a real channel.
 */
class LocalBashStream extends EventEmitter {
  readonly stderr = new EventEmitter();
  write(data: string): void {
    const run = spawnSync('bash', ['-c', data], { maxBuffer: 64 * 1024 * 1024 });
    queueMicrotask(() => {
      for (let i = 0; i < run.stdout.length; i += 64 * 1024) {
        this.emit('data', run.stdout.subarray(i, i + 64 * 1024));
      }
      this.stderr.emit('data', run.stderr);
    });
  }
  end(): void {}
  destroy(): void {
    queueMicrotask(() => this.emit('close'));
  }
}

describe('readFile over a real shell', () => {
  it('returns a capped read of a file past the 2MB default instead of a cut-off error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bssh-read-'));
    const file = path.join(dir, 'big.log');
    fs.writeFileSync(file, 'a'.repeat(2 * 1024 * 1024 + 4096));
    const pool = poolWithShell(new LocalBashStream() as unknown as FakeShellStream);

    const result = await readFile(pool, HOST, file);

    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(2 * 1024 * 1024);
    pool.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('readFileChunk', () => {
  /** SFTP stand-in whose reads never return more than `maxRead` bytes at once. */
  function poolWithFile(content: Buffer, maxRead: number) {
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
    client.end = () => client.emit('close');
    client.sftp = (cb: (err: null, sftp: unknown) => void) => {
      const sftp = new EventEmitter() as EventEmitter & Record<string, unknown>;
      sftp.stat = (_p: string, done: (err: null, st: unknown) => void) =>
        done(null, { mode: 0o100644, size: content.length, mtime: 42 });
      sftp.open = (_p: string, _flags: string, done: (err: null, h: unknown) => void) =>
        done(null, Buffer.from('h'));
      sftp.read = (
        _h: unknown,
        buf: Buffer,
        off: number,
        len: number,
        pos: number,
        done: (err: null, read: number) => void,
      ) => {
        const n = content.copy(buf, off, pos, Math.min(pos + Math.min(len, maxRead), content.length));
        done(null, n);
      };
      sftp.close = (_h: unknown, done: (err: null) => void) => done(null);
      cb(null, sftp);
    };
    return new SshPool({ home: '/home/op', connect: async () => client as unknown as Client });
  }

  it('fills the whole chunk even when the server answers with short reads', async () => {
    const content = Buffer.from(Array.from({ length: 100 }, (_, i) => i % 256));
    const pool = poolWithFile(content, 7);

    const chunk = await readFileChunk(pool, HOST, '/srv/app/blob.bin', 0, 64);

    expect(chunk.data.equals(content.subarray(0, 64))).toBe(true);
    expect(chunk.eof).toBe(false);
    expect(chunk.size).toBe(100);
    pool.closeAll();
  });

  it('clamps the tail chunk to the file size and reports eof', async () => {
    const content = Buffer.from(Array.from({ length: 100 }, (_, i) => i % 256));
    const pool = poolWithFile(content, 64);

    const chunk = await readFileChunk(pool, HOST, '/srv/app/blob.bin', 80, 64);

    expect(chunk.data.equals(content.subarray(80))).toBe(true);
    expect(chunk.eof).toBe(true);
    pool.closeAll();
  });

  it('keeps NUL bytes instead of refusing them the way the text read does', async () => {
    const content = Buffer.from([0x89, 0x50, 0x00, 0x00, 0x1a]);
    const pool = poolWithFile(content, 64);

    const chunk = await readFileChunk(pool, HOST, '/srv/app/logo.png', 0, 64);

    expect(chunk.data.equals(content)).toBe(true);
    pool.closeAll();
  });
});

/**
 * Rename and delete — the mutations the file-tree context menu offers.
 *
 * The failure being guarded is destructive rather than cosmetic: SFTP's rename
 * may overwrite the target depending on the server, and a delete must not
 * follow a symlink into what it points at.
 */
describe('renameEntry / deleteEntry', () => {
  interface SftpCalls {
    renamed: Array<[string, string]>;
    unlinked: string[];
    /** Scripts run on the internal shell. */
    shell: string[];
  }

  /** SFTP stand-in carrying just what a rename/delete decision reads. */
  function poolWithRemote(opts: {
    lstat?: Record<string, number | undefined>;
    shellExitCode?: number;
  }) {
    const counters = newCounters();
    const calls: SftpCalls = { renamed: [], unlinked: [], shell: counters.commands };
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
    client.end = () => client.emit('close');
    const shell = makeInternalShell(counters, '', opts.shellExitCode ?? 0);
    client.exec = (command: string, _o: unknown, cb: (err: null, stream: unknown) => void) => {
      cb(null, command === 'echo "$SHELL"' ? fakeShellProbe() : shell);
    };
    client.sftp = (cb: (err: null, sftp: unknown) => void) => {
      const sftp = new EventEmitter() as EventEmitter & Record<string, unknown>;
      sftp.lstat = (p: string, done: (err: unknown, st: unknown) => void) => {
        const mode = opts.lstat?.[p];
        if (mode === undefined) {
          done(new Error(`ENOENT: ${p}`), undefined);
          return;
        }
        done(null, { mode, size: 12, mtime: 7 });
      };
      sftp.rename = (from: string, to: string, done: (err: unknown) => void) => {
        calls.renamed.push([from, to]);
        done(null);
      };
      sftp.unlink = (p: string, done: (err: unknown) => void) => {
        calls.unlinked.push(p);
        done(null);
      };
      cb(null, sftp);
    };
    const pool = new SshPool({ home: '/home/op', connect: async () => client as unknown as Client });
    return { pool, calls };
  }

  const FILE_MODE = 0o100644;
  const DIR_MODE = 0o040755;

  it('renames a file without overwriting, in one call', async () => {
    const { pool, calls } = poolWithRemote({ lstat: { '/srv/app/a.txt': FILE_MODE } });

    const result = await renameEntry(pool, HOST, '/srv/app/a.txt', '/srv/app/b.txt');

    expect(calls.renamed).toEqual([['/srv/app/a.txt', '/srv/app/b.txt']]);
    expect(result.path).toBe('/srv/app/b.txt');
    expect(result.type).toBe('file');
    pool.closeAll();
  });

  it('refuses to rename onto an existing target', async () => {
    const { pool, calls } = poolWithRemote({
      lstat: { '/srv/app/a.txt': FILE_MODE, '/srv/app/b.txt': FILE_MODE },
    });

    await expect(renameEntry(pool, HOST, '/srv/app/a.txt', '/srv/app/b.txt')).rejects.toThrow(
      /already exists/,
    );

    // The decisive part: nothing was renamed, so the target is still intact.
    expect(calls.renamed).toEqual([]);
    pool.closeAll();
  });

  it('refuses to rename a missing source', async () => {
    const { pool, calls } = poolWithRemote({ lstat: {} });

    await expect(renameEntry(pool, HOST, '/srv/app/gone.txt', '/srv/app/b.txt')).rejects.toThrow(
      /not found/,
    );

    expect(calls.renamed).toEqual([]);
    pool.closeAll();
  });

  it('refuses to rename a FIFO or device node', async () => {
    const { pool, calls } = poolWithRemote({ lstat: { '/srv/app/pipe': 0o010644 } });

    await expect(renameEntry(pool, HOST, '/srv/app/pipe', '/srv/app/pipe2')).rejects.toThrow(
      /special files/,
    );

    expect(calls.renamed).toEqual([]);
    pool.closeAll();
  });

  it('deletes a file with unlink', async () => {
    const { pool, calls } = poolWithRemote({ lstat: { '/srv/app/a.txt': FILE_MODE } });

    const result = await deleteEntry(pool, HOST, '/srv/app/a.txt');

    expect(calls.unlinked).toEqual(['/srv/app/a.txt']);
    expect(calls.shell).toEqual([]);
    expect(result.type).toBe('file');
    pool.closeAll();
  });

  it('unlinks a symlink rather than what it points at', async () => {
    const { pool, calls } = poolWithRemote({ lstat: { '/srv/app/link': 0o120777 } });

    await deleteEntry(pool, HOST, '/srv/app/link');

    expect(calls.unlinked).toEqual(['/srv/app/link']);
    expect(calls.shell).toEqual([]);
    pool.closeAll();
  });

  it('deletes a directory tree with one rm -rf', async () => {
    const { pool, calls } = poolWithRemote({ lstat: { "/srv/app/it's full": DIR_MODE } });

    const result = await deleteEntry(pool, HOST, "/srv/app/it's full");

    expect(calls.shell).toEqual(["rm -rf -- '/srv/app/it'\\''s full'"]);
    expect(calls.unlinked).toEqual([]);
    expect(result.type).toBe('dir');
    pool.closeAll();
  });

  it('reports a failed rm -rf instead of claiming success', async () => {
    const { pool } = poolWithRemote({ lstat: { '/srv/app/locked': DIR_MODE }, shellExitCode: 1 });

    await expect(deleteEntry(pool, HOST, '/srv/app/locked')).rejects.toThrow(/failed to delete/);
    pool.closeAll();
  });

  it('deletes nothing when the path is not there', async () => {
    const { pool, calls } = poolWithRemote({ lstat: {} });

    await expect(deleteEntry(pool, HOST, '/srv/app/gone')).rejects.toThrow(/not found/);

    expect(calls.unlinked).toEqual([]);
    expect(calls.shell).toEqual([]);
    pool.closeAll();
  });

  it('refuses to delete the remote root', async () => {
    const { pool, calls } = poolWithRemote({ lstat: { '/': DIR_MODE } });

    await expect(deleteEntry(pool, HOST, '/')).rejects.toThrow(/refusing to delete/);

    expect(calls.shell).toEqual([]);
    pool.closeAll();
  });
});

/**
 * `writeFile`'s one-round-trip shape: the overwrite-conflict check (when
 * requested) and the write itself are the SAME command, dispatched through
 * the pooled long-lived shell (`pool.run`, going through `client.shell()`),
 * not a series of SFTP round trips. `getRemoteCaps`'s own probe still costs
 * its own round trip the first time a host is touched on a pool, so every
 * case below scripts that probe response ahead of the write's own — see
 * remote-caps.test.ts, which this fake's framing contract matches.
 */
describe('writeFile', () => {
  const MARKER = /__kwork_[a-z0-9]+__/;

  /** Same framing contract as remote-caps.test.ts's fake shell stream. */
  class FakeShellStream extends EventEmitter {
    readonly stderr = new EventEmitter();
    readonly writes: string[] = [];
    /** Answer for each shell write in order; the first is always the shell's own priming `:`. */
    script: Array<{ stdout?: string; rc?: number }> = [];

    write(data: string): void {
      this.writes.push(data);
      const id = MARKER.exec(data)?.[0];
      if (!id) return;
      const step = this.script.length ? this.script.shift() : { rc: 0 };
      queueMicrotask(() => {
        if (step?.stdout) this.emit('data', Buffer.from(step.stdout));
        this.emit('data', Buffer.from(`\n${id}${step?.rc ?? 0}\n`));
        this.stderr.emit('data', Buffer.from(`\n${id}\n`));
      });
    }
    end(): void {}
    destroy(): void {
      queueMicrotask(() => this.emit('close'));
    }
  }

  /**
   * `open()` execs `echo "$SHELL"` first to pick the login command (see
   * command-shell.ts's `resolveLoginCommand`) — routed here without landing
   * in `execCommands`, which every mkdirp assertion below counts exactly.
   */
  function fakeShellProbe(): EventEmitter & { stderr: EventEmitter } {
    const probe = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
    probe.stderr = new EventEmitter();
    queueMicrotask(() => {
      probe.emit('data', Buffer.from('/bin/bash\n'));
      probe.emit('close');
    });
    return probe;
  }

  /** ssh2 Client stand-in offering `exec()` for both the persistent shell (pool.run) and one-off commands (mkdirp's pool.exec). */
  function makeClient(stream: FakeShellStream, execCommands: string[]) {
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
    client.end = () => client.emit('close');
    client.exec = (command: string, _o: unknown, cb: (err: null, s: unknown) => void) => {
      if (command === 'echo "$SHELL"') {
        cb(null, fakeShellProbe());
        return;
      }
      if (command === 'bash --login') {
        cb(null, stream);
        return;
      }
      execCommands.push(command);
      const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
      s.stderr = new EventEmitter();
      s.write = () => true;
      s.end = () => {};
      cb(null, s);
      setImmediate(() => s.emit('close', 0));
    };
    return client as unknown as Client;
  }

  function poolWith(stream: FakeShellStream, execCommands: string[] = []): SshPool {
    return new SshPool({ home: '/home/op', connect: async () => makeClient(stream, execCommands) });
  }

  /** Priming `:` + the GNU-dialect probe `getRemoteCaps` issues before any write. */
  const primeAndProbe = [{ rc: 0 }, { stdout: 'GNU 1 2\n', rc: 0 }];

  it('writes a new file with no checkConflict and returns fresh mtime/size', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'OK 42 12345\n', rc: 0 }];
    const pool = poolWith(stream);

    const result = await writeFile(pool, HOST, '/srv/app/new.txt', 'hello');

    expect(result).toEqual({
      conflict: false,
      path: '/srv/app/new.txt',
      bytes: 5,
      size: 42,
      mtime: 12345,
      transport: 'shell',
    });
    // priming + probe + exactly one write command — the whole point of this
    // rewrite (the old shape cost five-plus SFTP round trips).
    expect(stream.writes).toHaveLength(3);
    expect(stream.writes[2]).not.toContain('if [ -e "$f" ]');
    expect(stream.writes[2]).toContain('head -c 5 > "$tmp" && mv "$tmp" "$f"');
    pool.closeAll();
  });

  it('checkConflict with no expected values refuses an existing file as exists-unseen, without writing', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'EXISTS_UNSEEN 100 500\n', rc: 0 }];
    const pool = poolWith(stream);

    const result = await writeFile(pool, HOST, '/srv/app/existing.txt', 'new content', { checkConflict: true });

    expect(result).toEqual({
      conflict: true,
      reason: 'exists-unseen',
      current: { size: 100, mtime: 500 },
      transport: 'shell',
    });
    // Nothing beyond the one combined check+write command was sent — no
    // separate `head -c ... > tmp` round trip after the conflict was found.
    expect(stream.writes).toHaveLength(3);
    expect(stream.writes[2]).toContain('if [ -e "$f" ]');
    expect(stream.writes[2]).toContain('EXISTS_UNSEEN');
    pool.closeAll();
  });

  it('leaves the shared shell usable for the next command after every conflict/failure outcome', async () => {
    // Every branch of buildWriteScript's generated script (EXISTS_UNSEEN,
    // CHANGED, NOSTAT, WRITEFAIL, WROTE_NOSTAT) must reach its `printf` by
    // falling through an `outcome` variable, never a bare `exit` — this
    // script runs inside command-shell.ts's own un-subshelled `{ … }` group
    // on the persistent shell, so `exit` there would kill the shell itself,
    // not just this command (exactly the bug `readFile`'s script had to
    // avoid too). Prove it by driving a real follow-up command afterward.
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'EXISTS_UNSEEN 100 500\n', rc: 0 }, { stdout: 'still alive\n', rc: 0 }];
    const pool = poolWith(stream);

    await writeFile(pool, HOST, '/srv/app/existing.txt', 'x', { checkConflict: true });
    const after = await pool.runInternal(HOST, 'echo still alive');

    expect(after.stdout).toBe('still alive\n');
    pool.closeAll();
  });

  it('checkConflict with matching expected mtime/size writes through', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'OK 11 700\n', rc: 0 }];
    const pool = poolWith(stream);

    const result = await writeFile(pool, HOST, '/srv/app/existing.txt', 'replaced', {
      checkConflict: true,
      expectedMtime: 500,
      expectedSize: 100,
    });

    expect(result).toEqual({
      conflict: false,
      path: '/srv/app/existing.txt',
      bytes: 8,
      size: 11,
      mtime: 700,
      transport: 'shell',
    });
    expect(stream.writes[2]).toContain('cur_size" != "100"');
    expect(stream.writes[2]).toContain('cur_mtime" != "500"');
    pool.closeAll();
  });

  it('checkConflict with mismatched expected values refuses as changed, without writing', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'CHANGED 999 111\n', rc: 0 }];
    const pool = poolWith(stream);

    const result = await writeFile(pool, HOST, '/srv/app/existing.txt', 'replaced', {
      checkConflict: true,
      expectedMtime: 500,
      expectedSize: 100,
    });

    expect(result).toEqual({
      conflict: true,
      reason: 'changed',
      current: { size: 999, mtime: 111 },
      transport: 'shell',
    });
    expect(stream.writes).toHaveLength(3);
    pool.closeAll();
  });

  it('checkConflict on a file that does not exist yet writes regardless of expected values', async () => {
    const stream = new FakeShellStream();
    // Simulates `[ -e "$f" ]` being false on the remote: straight to OK, the
    // conflict branch (and the expected values embedded in it) never fires.
    stream.script = [...primeAndProbe, { stdout: 'OK 8 900\n', rc: 0 }];
    const pool = poolWith(stream);

    const result = await writeFile(pool, HOST, '/srv/app/brand-new.txt', 'new-file', {
      checkConflict: true,
      expectedMtime: 500,
      expectedSize: 100,
    });

    expect(result).toEqual({
      conflict: false,
      path: '/srv/app/brand-new.txt',
      bytes: 8,
      size: 8,
      mtime: 900,
      transport: 'shell',
    });
    // Structurally guarded: the whole conflict apparatus sits inside
    // `if [ -e "$f" ]; then … fi`, strictly before the unconditional write
    // line, so a real shell skips it entirely when the file is new.
    const sent = stream.writes[2];
    const guardStart = sent.indexOf('if [ -e "$f" ]');
    const writeLine = sent.indexOf('head -c 8 > "$tmp"');
    expect(guardStart).toBeGreaterThanOrEqual(0);
    expect(writeLine).toBeGreaterThan(guardStart);
    pool.closeAll();
  });

  it('rejects content containing a NUL byte before any round trip at all', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'OK 1 1\n', rc: 0 }];
    const pool = poolWith(stream);

    await expect(writeFile(pool, HOST, '/srv/app/bin.dat', 'a\0b')).rejects.toMatchObject({
      name: 'SshDiagError',
      code: 'INTERNAL',
    });

    // No connection was ever even opened — the check runs before getRemoteCaps.
    expect(pool.size()).toBe(0);
    expect(stream.writes).toHaveLength(0);
    pool.closeAll();
  });

  it('embeds the exact byte length, not a guess, so content with no trailing newline round-trips exactly', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'OK 3 1\n', rc: 0 }];
    const pool = poolWith(stream);

    // No trailing `\n` — the case command-shell.ts's heredoc mechanism would
    // otherwise silently grow by one byte if this piped content through a
    // plain `cat` instead of truncating to a known length with `head -c`.
    await writeFile(pool, HOST, '/srv/app/f.txt', 'abc');

    expect(stream.writes[2]).toContain('head -c 3 > "$tmp"');
    pool.closeAll();
  });

  it('embeds the exact byte length for content that DOES end in a newline too', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'OK 4 1\n', rc: 0 }];
    const pool = poolWith(stream);

    await writeFile(pool, HOST, '/srv/app/f.txt', 'abc\n');

    expect(stream.writes[2]).toContain('head -c 4 > "$tmp"');
    pool.closeAll();
  });

  it('uses the UTF-8 byte length, not the JS string length, for multi-byte content', async () => {
    const stream = new FakeShellStream();
    const content = '你好世界'; // 4 chars, 12 UTF-8 bytes — very different from .length
    stream.script = [...primeAndProbe, { stdout: 'OK 12 1\n', rc: 0 }];
    const pool = poolWith(stream);

    const result = await writeFile(pool, HOST, '/srv/app/f.txt', content);

    expect(Buffer.byteLength(content, 'utf8')).toBe(12);
    expect(stream.writes[2]).toContain('head -c 12 > "$tmp"');
    expect(result).toMatchObject({ bytes: 12 });
    pool.closeAll();
  });

  it('creates the parent directory and retries once when the write fails for a missing directory', async () => {
    const stream = new FakeShellStream();
    stream.script = [
      ...primeAndProbe,
      { stdout: 'WRITEFAIL\n', rc: 0 },
      { rc: 0 }, // the mkdirp command
      { stdout: 'OK 7 2000\n', rc: 0 },
    ];
    const pool = poolWith(stream);

    const result = await writeFile(pool, HOST, '/srv/app/new/dir/f.txt', 'content');

    expect(result).toEqual({
      conflict: false,
      path: '/srv/app/new/dir/f.txt',
      bytes: 7,
      size: 7,
      mtime: 2000,
      transport: 'shell',
    });
    // mkdirp now rides the internal shell too — no dedicated exec channel.
    const mkdirWrite = stream.writes.find((w) => w.includes('mkdir -p'));
    expect(mkdirWrite).toBeDefined();
    expect(mkdirWrite).toContain("'/srv/app/new/dir'");
    // priming + probe + failed write + mkdirp + retried write.
    expect(stream.writes).toHaveLength(5);
    pool.closeAll();
  });

  it('throws a clear error when the retry after mkdirp also fails', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'WRITEFAIL\n', rc: 0 }, { stdout: 'WRITEFAIL\n', rc: 0 }];
    const pool = poolWith(stream, []);

    await expect(writeFile(pool, HOST, '/srv/app/new/dir/f.txt', 'content')).rejects.toMatchObject({
      name: 'SshDiagError',
      code: 'INTERNAL',
    });
    pool.closeAll();
  });

  it('throws a clear error instead of defaulting to mtime 0 when the pre-write stat fails', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'NOSTAT\n', rc: 0 }];
    const pool = poolWith(stream);

    await expect(
      writeFile(pool, HOST, '/srv/app/f.txt', 'x', { checkConflict: true }),
    ).rejects.toMatchObject({ name: 'SshDiagError', code: 'INTERNAL' });
    pool.closeAll();
  });

  it('throws a clear error instead of defaulting to mtime 0 when the post-write stat fails', async () => {
    const stream = new FakeShellStream();
    stream.script = [...primeAndProbe, { stdout: 'WROTE_NOSTAT\n', rc: 0 }];
    const pool = poolWith(stream);

    await expect(writeFile(pool, HOST, '/srv/app/f.txt', 'x')).rejects.toMatchObject({
      name: 'SshDiagError',
      code: 'INTERNAL',
    });
    pool.closeAll();
  });
});

/**
 * Both walks are long-running shell commands, so the per-op budget and the
 * requester's cancellation must reach `pool.exec` — otherwise a dropped UI
 * socket leaves `find` / `rg` running and the node's budget has no effect.
 */
describe('time budget forwarding', () => {
  const OUT = ['.', './a', '---kwork-ssh-files---', './a.ts', ''].join('\n');

  it('tree forwards the request timeoutMs and signal into pool.runInternal', async () => {
    const pool = poolWith(newCounters(), { stdout: OUT });
    const controller = new AbortController();
    const seen: Array<{ timeoutMs?: number; signal?: AbortSignal }> = [];
    vi.spyOn(pool, 'runInternal').mockImplementation(async (_host, _command, opts = {}) => {
      seen.push({ timeoutMs: opts.timeoutMs, signal: opts.signal });
      return { stdout: OUT, stderr: '', exitCode: 0, truncated: false };
    });

    await tree(pool, HOST, '/srv/app', { timeoutMs: 1234, signal: controller.signal });

    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(1234);
    expect(seen[0].signal).toBe(controller.signal);
    pool.closeAll();
  });

  it('tree applies its conservative default when the request carries no budget', async () => {
    const pool = poolWith(newCounters(), { stdout: OUT });
    const seen: Array<{ timeoutMs?: number }> = [];
    vi.spyOn(pool, 'runInternal').mockImplementation(async (_host, _command, opts = {}) => {
      seen.push({ timeoutMs: opts.timeoutMs });
      return { stdout: OUT, stderr: '', exitCode: 0, truncated: false };
    });

    await tree(pool, HOST, '/srv/app');

    expect(seen[0].timeoutMs).toBe(TREE_TIMEOUT_MS);
    pool.closeAll();
  });

  it('grep forwards the request timeoutMs and signal into pool.runInternal', async () => {
    const pool = poolWith(newCounters(), { stdout: 'RG\n./a.ts:3:hit\n' });
    const controller = new AbortController();
    const seen: Array<{ timeoutMs?: number; signal?: AbortSignal }> = [];
    vi.spyOn(pool, 'runInternal').mockImplementation(async (_host, _command, opts = {}) => {
      seen.push({ timeoutMs: opts.timeoutMs, signal: opts.signal });
      return { stdout: 'RG\n./a.ts:3:hit\n', stderr: '', exitCode: 0, truncated: false };
    });

    await grep(pool, HOST, '/srv/app', 'hit', { timeoutMs: 4321, signal: controller.signal });

    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(4321);
    expect(seen[0].signal).toBe(controller.signal);
    pool.closeAll();
  });

  it('grep applies its conservative default when the request carries no budget', async () => {
    const pool = poolWith(newCounters(), { stdout: 'GREP\n' });
    const seen: Array<{ timeoutMs?: number }> = [];
    vi.spyOn(pool, 'runInternal').mockImplementation(async (_host, _command, opts = {}) => {
      seen.push({ timeoutMs: opts.timeoutMs });
      return { stdout: 'GREP\n', stderr: '', exitCode: 0, truncated: false };
    });

    await grep(pool, HOST, '/srv/app', 'hit');

    expect(seen[0].timeoutMs).toBe(GREP_TIMEOUT_MS);
    pool.closeAll();
  });
});

describe('glob', () => {
  it('follows the Glob tool rules: `*` stays in one directory, a bare name matches at any depth', () => {
    expect(globToRegExp('src/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/deep/c.ts')).toBe(false);
    expect(globToRegExp('src/**/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('src/**/*.ts').test('src/deep/c.ts')).toBe(true);
    expect(globToRegExp('*.ts').test('src/deep/c.ts')).toBe(true);
    expect(globToRegExp('*.TS').test('a.ts')).toBe(true);
  });

  it('returns only matching files, one internal command, sorted and capped', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: ['./src/b.ts', './src/deep/c.ts', './README.md', './src/a.ts', ''].join('\n') });

    const result = await glob(pool, HOST, '/srv/app', 'src/*.ts', { cap: 1 });

    expect(counters.shellRuns).toBe(1);
    expect(result).toEqual({ root: '/srv/app', files: ['src/a.ts'], truncated: true });
    pool.closeAll();
  });

  it('gives the same files with and without ripgrep on the host', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-glob-'));
    for (const rel of ['a.ts', '.env.ts', 'src/b.ts', 'src/deep/c.ts', '.hidden/x.ts', 'node_modules/y.ts', 'README.md']) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), '');
    }
    // A PATH holding only find and head: `command -v rg` fails, so the find branch runs.
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-glob-bin-'));
    for (const tool of ['find', 'head']) fs.symlinkSync(`/usr/bin/${tool}`, path.join(bin, tool));
    const run = (pattern: string, env: NodeJS.ProcessEnv) => {
      const out = spawnSync('/bin/sh', ['-c', buildGlobCommand(root, 12, pattern, 500)], { env, encoding: 'utf8' }).stdout;
      const re = globToRegExp(pattern);
      return out
        .split('\n')
        .map((l) => l.trim().replace(/^\.\//, ''))
        .filter((l) => l && re.test(l))
        .sort();
    };
    try {
      const expected = ['.env.ts', 'a.ts', 'src/b.ts', 'src/deep/c.ts'];
      expect(run('*.ts', { PATH: bin })).toEqual(expected);
      if (spawnSync('/bin/sh', ['-c', 'command -v rg']).status === 0) {
        expect(run('*.ts', { PATH: process.env.PATH })).toEqual(expected);
      }
      expect(run('src/*.ts', { PATH: bin })).toEqual(['src/b.ts']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe('grep maxDepth', () => {
  it('limits both rg and the find + grep fallback to the given depth', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'RG\n' });

    await grep(pool, HOST, '/srv/app', 'hit', { maxDepth: 2 });

    const script = innerScript(counters.commands[0]);
    expect(script).toContain('--max-depth 2');
    expect(script).toContain('find . -maxdepth 2');
    expect(script).toContain('xargs -0 -r grep -nIH');
    pool.closeAll();
  });

  it('stops at the depth when the host has no ripgrep', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-grep-'));
    fs.mkdirSync(path.join(root, 'a/b'), { recursive: true });
    fs.writeFileSync(path.join(root, 'top.txt'), 'hit\n');
    fs.writeFileSync(path.join(root, 'a/b/deep.txt'), 'hit\n');
    // A PATH without rg, so the find + grep fallback runs.
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-grep-bin-'));
    for (const tool of ['find', 'head', 'xargs', 'grep']) fs.symlinkSync(`/usr/bin/${tool}`, path.join(bin, tool));
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'GREP\n' });
    try {
      await grep(pool, HOST, root, 'hit', { maxDepth: 1 });
      const out = spawnSync('/bin/sh', ['-c', innerScript(counters.commands[0])], {
        env: { PATH: bin },
        encoding: 'utf8',
      }).stdout;
      expect(out).toContain('./top.txt:1:hit');
      expect(out).not.toContain('deep.txt');
    } finally {
      pool.closeAll();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});
