import { describe, expect, it } from 'vitest';

import { resolveHost } from '../src/tools/resolve.js';
import type { HostEntry } from '../src/hoststore.js';

const hosts: HostEntry[] = [
  { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' },
  { id: 'web-2', host: '10.0.0.2', port: 22, user: 'deploy', auth: 'key' },
  { id: 'db', host: '10.0.0.2', port: 22, user: 'ops', auth: 'password' },
];

describe('resolveHost', () => {
  it('matches by id (alias) first', () => {
    const r = resolveHost(hosts, 'web-1');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.entry.id).toBe('web-1');
  });

  it('matches a unique hostname', () => {
    const r = resolveHost(hosts, '10.0.0.1');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.entry.id).toBe('web-1');
  });

  it('returns not-ok on duplicate hostname', () => {
    const r = resolveHost(hosts, '10.0.0.2');
    expect(r.ok).toBe(false);
  });

  it('returns not-ok for unconfigured host', () => {
    const r = resolveHost(hosts, 'unknown');
    expect(r.ok).toBe(false);
  });
});
