import { describe, expect, it, vi } from 'vitest';

const { handlers, open, win } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  open: vi.fn(),
  win: { id: 'main' },
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  shell: {},
  app: { getPath: () => '/tmp/kwork-test' },
  Notification: class {},
  BrowserWindow: { fromWebContents: () => win },
}));
vi.mock('../../notificationService.js', () => ({ showTeamInboxToast: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../secondary-windows.js', () => ({ openTeamIssueInNewWindow: open }));
vi.mock('../teamEvents.js', () => ({ teamEventStream: { start: vi.fn() } }));
vi.mock('../../awb/folderZip.js', () => ({}));
vi.mock('../../awb/importLocalFolder.js', () => ({ describeTooLarge: () => '' }));
vi.mock('../teamHttp.js', () => ({ TEAM_METHODS: [], TeamHttpError: Error }));

import { parseTeamIssueTarget, registerTeamIpc } from '../ipc';

describe('team:openIssueWindow', () => {
  it('只收字母数字和 _-，不让渲染进程往窗口地址里塞别的东西', () => {
    expect(parseTeamIssueTarget('s1', 'i-1_a')).toEqual({ spaceId: 's1', issueId: 'i-1_a' });
    expect(parseTeamIssueTarget('s1', '../x')).toBeNull();
    expect(parseTeamIssueTarget('s1/x', 'i1')).toBeNull();
    expect(parseTeamIssueTarget('s1', 'i1?x=1')).toBeNull();
    expect(parseTeamIssueTarget('', 'i1')).toBeNull();
    expect(parseTeamIssueTarget('s1', 5)).toBeNull();
  });

  it('合法目标新开窗口，非法目标不开', () => {
    registerTeamIpc();
    const handle = handlers.get('team:openIssueWindow')!;
    expect(handle({ sender: {} }, 's1', '../x')).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(handle({ sender: {} }, 's1', 'i1')).toBe(true);
    expect(open).toHaveBeenCalledWith('s1', 'i1', win);
  });
});
