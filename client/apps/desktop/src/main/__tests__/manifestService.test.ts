// Modified by the Kwork project.
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { productMode, canary, requestMock } = vi.hoisted(() => ({
  productMode: { enabled: true },
  canary: { enabled: false },
  requestMock: vi.fn(),
}));

vi.mock('electron', () => ({ app: { isPackaged: true }, net: { request: requestMock } }));
vi.mock('../../shared/awbProductMode', () => ({
  isAwbProductModeEnabled: () => productMode.enabled,
}));
vi.mock('../awb/controlPlane', () => ({
  getAwbControlPlaneUrl: () => 'https://control.example.test',
}));
vi.mock('../clientEndpointsService', () => ({
  getClientEndpoint: () => 'https://cdn.example.test/desktop',
}));
vi.mock('../canaryFlagStore', () => ({ read: () => canary.enabled }));
vi.mock('../logger', () => ({ createLogger: () => ({ info: vi.fn(), error: vi.fn() }) }));

describe('resolveDesktopReleaseBaseUrl', () => {
  beforeEach(() => {
    productMode.enabled = true;
    canary.enabled = false;
    requestMock.mockReset();
  });

  it('uses the fixed control plane while signed out', async () => {
    const { resolveDesktopReleaseBaseUrl } = await import('../manifestService');
    expect(resolveDesktopReleaseBaseUrl()).toBe('https://control.example.test/client-updates');
  });

  it('keeps the original CDN outside AWB product mode', async () => {
    productMode.enabled = false;
    const { resolveDesktopReleaseBaseUrl } = await import('../manifestService');
    expect(resolveDesktopReleaseBaseUrl()).toBe('https://cdn.example.test/desktop');
  });

  it('always requests stable manifest from the control plane', async () => {
    class MockRequest extends EventEmitter {
      abort = vi.fn();
      end = vi.fn();
    }
    const request = new MockRequest();
    requestMock.mockReturnValue(request);
    canary.enabled = true;
    const { fetchManifest, resolveDesktopReleaseBaseUrl } = await import('../manifestService');
    void fetchManifest(undefined, undefined, resolveDesktopReleaseBaseUrl());
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringMatching(
        /^https:\/\/control\.example\.test\/client-updates\/manifest-[^/]+\.json\?t=\d+$/,
      ),
    );
    expect(requestMock.mock.calls[0]?.[0]).not.toContain('-canary.json');
  });

  it('aborts an unread non-200 response before removing cancellation ownership', async () => {
    const request = Object.assign(new EventEmitter(), { end: vi.fn(), abort: vi.fn() });
    const response = Object.assign(new EventEmitter(), { statusCode: 404 });
    requestMock.mockReturnValueOnce(request);
    const controller = new AbortController();
    const { fetchManifest } = await import('../manifestService');
    const pending = fetchManifest(1_000, controller.signal);
    request.emit('response', response);
    await expect(pending).resolves.toBeNull();
    expect(request.abort).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(request.abort).toHaveBeenCalledTimes(1);
  });
});
