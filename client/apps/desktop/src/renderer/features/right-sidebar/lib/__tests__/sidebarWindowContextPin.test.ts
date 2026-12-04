import { describe, expect, it } from 'vitest';

import { pinSidebarWindowContext } from '../sidebarWindowContextPin';

const base = {
  sessionId: 's1',
  workdir: '/w/proj',
  remoteHostId: 'awb',
  deviceLinkDeviceId: null,
  available: true,
};

describe('pinSidebarWindowContext', () => {
  it('keeps the pinned session when only the session changed inside one workspace', () => {
    expect(pinSidebarWindowContext(base, { ...base, sessionId: 's2' }).sessionId).toBe('s1');
  });

  it('follows the main window when the workspace changes', () => {
    expect(
      pinSidebarWindowContext(base, { ...base, sessionId: 's2', workdir: '/w/other' }),
    ).toMatchObject({ sessionId: 's2', workdir: '/w/other' });
    // 同路径不同宿主 = 不同机器上的不同目录
    expect(
      pinSidebarWindowContext(base, { ...base, sessionId: 's2', remoteHostId: 'ssh-1' }).sessionId,
    ).toBe('s2');
    expect(
      pinSidebarWindowContext(base, { ...base, sessionId: 's2', deviceLinkDeviceId: 'd1' })
        .sessionId,
    ).toBe('s2');
  });

  it('adopts next verbatim when either side has no usable session', () => {
    const blank = { ...base, sessionId: null, workdir: null, available: false };
    expect(pinSidebarWindowContext(null, base)).toBe(base);
    expect(pinSidebarWindowContext(blank, base)).toBe(base);
    expect(pinSidebarWindowContext(base, blank)).toBe(blank);
  });
});
