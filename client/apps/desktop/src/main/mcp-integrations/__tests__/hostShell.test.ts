/**
 * The resident host shell, exercised against the real shell of whatever
 * platform the suite runs on — `/bin/sh` on CI and dev boxes, PowerShell on a
 * Windows machine. Both branches matter and they are fed differently (see
 * host-shell.ts), so the behaviour is written once and the commands come from
 * a per-platform dialect.
 *
 * What is being pinned down is the framing contract: what comes back must be
 * the command's own output, never the marker lines, never the previous
 * command's tail — and the state a command leaves behind must still be there
 * next time, which is the whole point of keeping the shell alive.
 */

import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

// host-shell only reaches electron through the logger; same treatment as the
// other main-side tests in this directory.
vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

import { HostCommandShell, planResidentShell } from '../host-shell.js';

const isWindows = process.platform === 'win32';

/** The same intent in each shell's own language. */
const dialect = isWindows
  ? {
      echo: (text: string) => `Write-Output '${text}'`,
      toStderr: (text: string) => `[Console]::Error.WriteLine('${text}')`,
      failWith1: 'cmd /c "exit 1"',
      pwd: '(Get-Location).Path',
      cd: (dir: string) => `Set-Location '${dir}'`,
      setVar: (name: string, value: string) => `$env:${name} = '${value}'`,
      readVar: (name: string) => `Write-Output $env:${name}`,
      catStdin: '$input',
      sleepLong: 'Start-Sleep -Seconds 30',
      dirA: 'C:\\Windows',
      dirB: 'C:\\',
    }
  : {
      echo: (text: string) => `echo '${text}'`,
      toStderr: (text: string) => `echo '${text}' >&2`,
      failWith1: 'false',
      pwd: 'pwd',
      cd: (dir: string) => `cd '${dir}'`,
      setVar: (name: string, value: string) => `export ${name}='${value}'`,
      readVar: (name: string) => `echo "$${name}"`,
      catStdin: 'cat',
      sleepLong: 'sleep 30',
      dirA: '/tmp',
      dirB: '/',
    };

function shellFor(): HostCommandShell {
  const plan = planResidentShell();
  if (!plan) throw new Error('no resident shell plan on this platform');
  return new HostCommandShell(plan, process.env);
}

const run = (
  shell: HostCommandShell,
  command: string,
  opts: { cwd?: string; input?: string; timeoutMs?: number } = {},
) => shell.run(command, { timeoutMs: 15_000, ...opts });

/** Windows line endings are not the point of any assertion here. */
const line = (text: string): string => text.replace(/\r\n/g, '\n').trim();

describe('planResidentShell', () => {
  it('plans a shell that reads its commands from stdin', () => {
    const plan = planResidentShell();
    expect(plan).not.toBeNull();
    if (isWindows) {
      // `-Command -` is the mode that reads stdin; without it there is nothing
      // to keep alive between calls.
      expect(plan?.args).toContain('-');
      expect(plan?.family).toBe('powershell');
    } else {
      expect(plan?.family).toBe('posix');
      expect(plan?.args).toEqual([]);
    }
  });
});

describe('HostCommandShell', () => {
  it('does not flag the very first shell as a reset', async () => {
    const shell = shellFor();
    expect((await run(shell, dialect.echo('first'))).shellReset).toBeUndefined();
    shell.close();
  });

  it('returns only the command output, with no marker lines', async () => {
    const shell = shellFor();
    const r = await run(shell, dialect.echo('hello'));
    expect(line(r.stdout)).toBe('hello');
    expect(r.stdout).not.toMatch(/__kwork_/);
    expect(line(r.stderr)).toBe('');
    expect(r.exitCode).toBe(0);
    shell.close();
  });

  it('keeps stdout and stderr apart and reports the exit code', async () => {
    const shell = shellFor();
    const r = await run(
      shell,
      `${dialect.echo('out')}\n${dialect.toStderr('err')}\n${dialect.failWith1}`,
    );
    expect(line(r.stdout)).toBe('out');
    expect(line(r.stderr)).toBe('err');
    expect(r.exitCode).toBe(1);
    shell.close();
  });

  it('carries cd and environment variables into the next command', async () => {
    const shell = shellFor();
    await run(shell, dialect.cd(dialect.dirA));
    expect(line((await run(shell, dialect.pwd)).stdout)).toBe(dialect.dirA);
    await run(shell, dialect.setVar('BEA_TEST', 'persisted'));
    expect(line((await run(shell, dialect.readVar('BEA_TEST'))).stdout)).toBe('persisted');
    shell.close();
  });

  it('treats cwd as a starting point, not a per-command prefix', async () => {
    const shell = shellFor();
    expect(line((await run(shell, dialect.pwd, { cwd: dialect.dirA })).stdout)).toBe(dialect.dirA);
    await run(shell, dialect.cd(dialect.dirB));
    // Same cwd requested again, so no cd is re-sent and the command's own move
    // survives — the behaviour a terminal has.
    expect(line((await run(shell, dialect.pwd, { cwd: dialect.dirA })).stdout)).toBe(dialect.dirB);
    shell.close();
  });

  it('feeds stdin without the command swallowing the marker', async () => {
    const shell = shellFor();
    const r = await run(shell, dialect.catStdin, { input: 'piped\n' });
    expect(line(r.stdout)).toBe('piped');
    // The shell is still usable, which it would not be if the command had
    // eaten the marker lines queued behind it.
    expect(line((await run(shell, dialect.echo('after'))).stdout)).toBe('after');
    shell.close();
  });

  it('runs commands in order rather than interleaving their output', async () => {
    const shell = shellFor();
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => run(shell, dialect.echo(`n=${n}`))),
    );
    expect(results.map((r) => line(r.stdout))).toEqual(['n=1', 'n=2', 'n=3', 'n=4', 'n=5']);
    shell.close();
  });

  it('times out a command that never finishes, then reopens for the next one', async () => {
    const shell = shellFor();
    await expect(run(shell, dialect.sleepLong, { timeoutMs: 400 })).rejects.toThrow(
      /exceeded 400ms/,
    );
    // The killed shell's `close` lands after the next command has already
    // started on a fresh one; it must not claim that innocent command.
    const next = await run(shell, dialect.echo('alive'));
    expect(line(next.stdout)).toBe('alive');
    // The fresh shell lost the old cd / variables; the result says so.
    expect(next.shellReset).toBe(true);
    expect((await run(shell, dialect.echo('again'))).shellReset).toBeUndefined();
    shell.close();
  });

  it('explains a bare `exit`, which ends the shell rather than the command', async () => {
    const shell = shellFor();
    // The command runs in this shell — that is what makes cd and environment
    // variables stick — so `exit` takes the shell with it. Say so plainly
    // instead of surfacing a bare pipe error.
    await expect(run(shell, 'exit 3')).rejects.toThrow(/host shell exited/);
    expect(line((await run(shell, dialect.echo('alive'))).stdout)).toBe('alive');
    shell.close();
  });

  it('does not leak the startup banner into the first command', async () => {
    const shell = shellFor();
    // Priming runs before any real command, so whatever the shell prints on
    // startup is already consumed.
    const r = await run(shell, dialect.echo('ok'));
    expect(line(r.stdout)).toBe('ok');
    shell.close();
  });

  it('round-trips non-ASCII output', async () => {
    const shell = shellFor();
    const r = await run(shell, dialect.echo('中文 ok'));
    expect(line(r.stdout)).toBe('中文 ok');
    shell.close();
  });

  it('shields a command that reads stdin when no input was given', async () => {
    const shell = shellFor();
    const r = await run(shell, dialect.catStdin, { timeoutMs: 3_000 });
    expect(line(r.stdout)).toBe('');
    expect(line((await run(shell, dialect.echo('alive'))).stdout)).toBe('alive');
    shell.close();
  });
});
