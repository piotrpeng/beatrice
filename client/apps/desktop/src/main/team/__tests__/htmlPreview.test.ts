import { beforeEach, describe, expect, it, vi } from 'vitest';

const sandbox = vi.hoisted(() => ({
  supplyMcpAppDocument: vi.fn(),
  removeMcpAppDocument: vi.fn(),
  assertMcpAppDocumentCaller: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, shell: {}, app: { getPath: () => '/tmp/kwork-test' } }));
vi.mock('../../notificationService.js', () => ({ showTeamInboxToast: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../teamEvents.js', () => ({ teamEventStream: { start: vi.fn() } }));
vi.mock('../../mcp-apps/sandboxProtocol.js', () => sandbox);
vi.mock('../../awb/folderZip.js', () => ({}));
vi.mock('../../awb/importLocalFolder.js', () => ({ describeTooLarge: () => 'too large' }));
vi.mock('../teamHttp.js', () => ({ TEAM_METHODS: ['GET'], TeamHttpError: class extends Error {} }));

import { HTML_PREVIEW_CSP, mountHtmlPreview, unmountHtmlPreview } from '../ipc';

beforeEach(() => {
  Object.values(sandbox).forEach((fn) => fn.mockReset());
});

describe('team html preview hosting', () => {
  it('hosts the html on the isolated MCP App scheme with its own CSP, bound to the caller', () => {
    const url = mountHtmlPreview('<script>1</script>', 'renderer:7');
    const m = /^cindy-mcp-app:\/\/([0-9a-f-]{36})-view\/resource$/.exec(url);
    expect(m).toBeTruthy();
    expect(sandbox.supplyMcpAppDocument).toHaveBeenCalledWith(
      { viewId: m![1], html: '<script>1</script>', csp: HTML_PREVIEW_CSP, prefersBorder: false },
      'renderer:7',
    );
  });

  it('lets inline / https scripts run but blocks network requests, frames and forms', () => {
    const d = Object.fromEntries(HTML_PREVIEW_CSP.split('; ').map((x) => [x.split(' ')[0], x.split(' ').slice(1)]));
    expect(d['script-src']).toEqual(expect.arrayContaining(["'unsafe-inline'", 'https:']));
    expect(d['connect-src']).toEqual(["'none'"]);
    expect(d['frame-src']).toEqual(["'none'"]);
    expect(d['form-action']).toEqual(["'none'"]);
    expect(d['default-src']).toEqual(["'none'"]);
  });

  it('rejects non-strings and oversized documents', () => {
    expect(() => mountHtmlPreview(1, 'renderer:7')).toThrow();
    expect(() => mountHtmlPreview('x'.repeat(4 * 1024 * 1024 + 1), 'renderer:7')).toThrow();
    expect(sandbox.supplyMcpAppDocument).not.toHaveBeenCalled();
  });

  it('only removes its own preview documents, after checking the caller', () => {
    const id = '0f0e0d0c-0b0a-4908-8706-050403020100';
    unmountHtmlPreview(`cindy-mcp-app://${id}-view/resource`, 'renderer:7');
    expect(sandbox.assertMcpAppDocumentCaller).toHaveBeenCalledWith(id, 'renderer:7');
    expect(sandbox.removeMcpAppDocument).toHaveBeenCalledWith(id);
    unmountHtmlPreview(`cindy-mcp-app://${id}/sandbox`, 'renderer:7');
    unmountHtmlPreview('https://example.com', 'renderer:7');
    expect(sandbox.removeMcpAppDocument).toHaveBeenCalledTimes(1);
  });
});
