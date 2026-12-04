/**
 * A remote pty must not outlive the terminal tab that opened it — an orphaned
 * shell keeps running on the customer's machine.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const closed: string[] = [];

vi.mock('../src/ssh2/shell.js', () => ({
  openShell: async () => ({
    write: () => {},
    resize: () => {},
    close: () => closed.push('closed'),
  }),
}));

describe('daemon shell lifetime', () => {
  it('closes every shell a connection opened when that connection drops', async () => {
    const { startSshDaemon } = await import('../src/daemon/server.js');

    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bssh-sh-'));
    await fs.promises.mkdir(path.join(tmp, '.ssh'), { recursive: true });
    await fs.promises.writeFile(
      path.join(tmp, '.ssh', 'hosts.json'),
      JSON.stringify([{ id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' }]),
    );
    const socketPath = path.join(tmp, 'ssh.sock');
    const running = await startSshDaemon({ home: tmp, socketPath, version: 't', idleExitMs: 0 });

    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(socketPath);
      socket.setEncoding('utf8');
      socket.on('error', reject);
      socket.on('connect', () => {
        socket.write(`${JSON.stringify({ id: 1, op: 'shell_open', args: { host: 'web-1' } })}\n`);
      });
      socket.on('data', () => {
        // Drop the connection the way a closed terminal tab would.
        socket.destroy();
        setTimeout(resolve, 50);
      });
    });

    expect(closed).toEqual(['closed']);
    await running.close();
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });
});
