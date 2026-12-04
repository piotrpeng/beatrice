import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { runQueued } from './typecheck-queued.mjs';

describe.runIf(process.platform === 'linux')('runQueued', () => {
  const dir = mkdtempSync(join(tmpdir(), 'typecheck-queued-'));
  const lockPath = join(dir, 'nested', 'typecheck.lock');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('runs at once when the lock is free and passes the exit code through', () => {
    const log = vi.fn();
    expect(runQueued('sh', ['-c', 'exit 3'], { lockPath, log })).toBe(3);
    expect(log).not.toHaveBeenCalled();
  });

  it('waits for the running holder before starting', async () => {
    const holder = spawn('flock', [lockPath, 'sh', '-c', 'echo held; sleep 0.3'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await once(holder.stdout, 'data');
    const log = vi.fn();
    const startedAt = Date.now();

    expect(runQueued('true', [], { lockPath, log })).toBe(0);

    expect(log).toHaveBeenCalledOnce();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
  });
});
