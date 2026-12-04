import { describe, expect, it } from 'vitest';

import { canRestoreSessionWorkspace } from '../../turn-change-set/workspaceRestoreGate.js';

describe('canRestoreSessionWorkspace', () => {
  it.each([
    { label: '本机会话', workingDir: 'C:/repo', remoteHostId: null, expected: true },
    { label: 'AWB 项目', workingDir: 'awb://epm-platform', remoteHostId: 'awb', expected: true },
    { label: 'AWB 工作树', workingDir: 'awb://ws/.cindy-worktrees/x', remoteHostId: 'awb', expected: true },
    { label: 'SSH 项目', workingDir: 'ssh://box/srv/app', remoteHostId: 'box', expected: true },
    { label: 'SSH 项目(裸路径旧写法)', workingDir: '/srv/app', remoteHostId: 'box', expected: true },
  ])('放行 $label', ({ workingDir, remoteHostId, expected }) => {
    expect(canRestoreSessionWorkspace({ workingDir, remoteHostId })).toBe(expected);
  });

  it('拒绝 device-link 会话(工作区在用户另一台设备上)', () => {
    expect(canRestoreSessionWorkspace({
      workingDir: '/srv/app',
      remoteHostId: 'box',
      deviceLinkDeviceId: 'phone-1',
    })).toBe(false);
    expect(canRestoreSessionWorkspace({
      workingDir: 'awb://ws',
      remoteHostId: 'awb',
      deviceLinkDeviceId: 'phone-1',
    })).toBe(false);
  });
});
