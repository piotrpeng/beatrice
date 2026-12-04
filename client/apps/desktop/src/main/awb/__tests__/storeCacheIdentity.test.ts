import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\tmp', on: vi.fn() },
}));
vi.mock('../../utils/atomicWriteFile', () => ({ atomicWriteFileSync: vi.fn() }));
vi.mock('../controlPlaneUrl', async () => {
  const actual = await vi.importActual<typeof import('../controlPlaneUrl')>('../controlPlaneUrl');
  return {
    ...actual,
    bakedInAwbControlPlaneUrl: () => 'http://baked-in.example.test',
  };
});

import {
  awbCacheEndpointId,
  awbDataOwnerId,
  clearAwbSessionCredentials,
  onAwbSessionCredentialsChanged,
  readAwbPublic,
  resolveAwbControlPlaneUrl,
  saveAwbSessionCredentials,
} from '../store';

const base = {
  user: 'user-1',
  operator: 'alice',
  displayName: 'Alice',
  nodeId: 'node-a',
  nodeUrl: 'https://node-a.example',
  nodeAccessToken: 'node-secret-a',
  nodeExpiresAt: 200,
};

describe('awbCacheEndpointId', () => {
  it('uses node identity and operator while ignoring token rotation', () => {
    const a = awbCacheEndpointId(base);
    const b = awbCacheEndpointId({
      ...base,
      nodeAccessToken: 'node-secret-b',
      nodeUrl: 'https://rotated-node-url.example',
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^awb:[a-f0-9]{24}$/);
    expect(a).not.toMatch(/secret|alice|node-a/);
  });

  it('isolates operators and nodes', () => {
    const a = awbCacheEndpointId(base);
    expect(awbCacheEndpointId({ ...base, operator: 'bob' })).not.toBe(a);
    expect(awbCacheEndpointId({ ...base, nodeId: 'node-b' })).not.toBe(a);
  });
});

it('keeps one desktop owner across node migration and separates servers and account IDs', () => {
  const account = { ...base, controlPlaneUrl: 'https://cp.example.test/' };
  const owner = awbDataOwnerId(account);
  expect(owner).toMatch(/^awb-[a-f0-9]{64}$/);
  expect(awbDataOwnerId({ ...account, controlPlaneUrl: 'https://cp.example.test' })).toBe(owner);
  for (const other of [
    { ...account, user: 'recreated-account' },
    { ...account, controlPlaneUrl: 'https://other.example.test' },
  ]) {
    expect(awbDataOwnerId(other)).not.toBe(owner);
    expect(awbCacheEndpointId(other)).not.toBe(awbCacheEndpointId(account));
  }
  const moved = { ...account, nodeId: 'node-b', nodeAccessToken: 'fresh-token' };
  expect(awbDataOwnerId(moved)).toBe(owner);
  expect(awbCacheEndpointId(moved)).not.toBe(awbCacheEndpointId(account));
});

describe('AWB session credentials change subscription', () => {
  it('notifies on save and clear, and supports unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = onAwbSessionCredentialsChanged(listener);
    saveAwbSessionCredentials(base);
    clearAwbSessionCredentials();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    saveAwbSessionCredentials({ ...base, nodeId: 'node-b' });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('AWB control plane URL persistence', () => {
  it('keeps the last control plane URL after logout', () => {
    saveAwbSessionCredentials({
      ...base,
      controlPlaneUrl: 'http://lab.example.test:8788/',
    });
    expect(readAwbPublic().controlPlaneUrl).toBe('http://lab.example.test:8788');
    const afterLogout = clearAwbSessionCredentials();
    expect(afterLogout.configured).toBe(false);
    expect(afterLogout.controlPlaneUrl).toBe('http://lab.example.test:8788');
    expect(resolveAwbControlPlaneUrl(null, afterLogout.controlPlaneUrl)).toBe(
      'http://lab.example.test:8788',
    );
  });
});
