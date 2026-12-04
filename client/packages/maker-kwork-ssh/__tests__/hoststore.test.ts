import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readHosts,
  readKnownHosts,
  readSecret,
  sshBaseDir,
  writeKnownHost,
} from '../src/hoststore.js';

function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'be-ssh-'));
}

describe('hoststore', () => {
  it('returns empty hosts when inventory missing or unreadable', () => {
    const home = makeHome();
    expect(readHosts(home)).toEqual([]);
    expect(readKnownHosts(home)).toEqual({});
  });

  it('reads hosts.json inventory', () => {
    const home = makeHome();
    const dir = sshBaseDir(home);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'hosts.json'),
      JSON.stringify([
        { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' },
      ]),
    );
    const hosts = readHosts(home);
    expect(hosts).toHaveLength(1);
    expect(hosts[0].id).toBe('web-1');
    expect(hosts[0].auth).toBe('key');
  });

  it('reads hashed secret files and falls back to legacy keys/<id>', () => {
    const home = makeHome();
    const dir = sshBaseDir(home);
    fs.mkdirSync(path.join(dir, 'keys'), { recursive: true });
    const hashed = createHash('sha1').update('业务机', 'utf8').digest('hex').slice(0, 16);
    fs.writeFileSync(path.join(dir, 'keys', `id-${hashed}`), 'HASHED');
    fs.writeFileSync(path.join(dir, 'keys', 'web-1'), 'LEGACY');
    expect(
      readSecret({ id: '业务机', host: 'h', port: 22, user: 'u', auth: 'key' }, home),
    ).toBe('HASHED');
    expect(
      readSecret({ id: 'web-1', host: 'h', port: 22, user: 'u', auth: 'key' }, home),
    ).toBe('LEGACY');
    expect(
      readSecret({ id: 'missing', host: 'h', port: 22, user: 'u', auth: 'key' }, home),
    ).toBeNull();
  });

  it('TOFU known_hosts write + read round-trips', () => {
    const home = makeHome();
    writeKnownHost(home, '10.0.0.1', 'AAA');
    writeKnownHost(home, '10.0.0.1:22', 'AAA');
    expect(readKnownHosts(home)['10.0.0.1']).toBe('AAA');
    expect(readKnownHosts(home)['10.0.0.1:22']).toBe('AAA');
  });
});
