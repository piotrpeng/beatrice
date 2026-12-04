import { describe, expect, it } from 'vitest';

import { buildSessionMovePatch } from '../features/cc-agent/sidebar/buildSessionMovePatch';

describe('buildSessionMovePatch (product mode)', () => {
  it('moves to an AWB workspace and binds the awb host', () => {
    expect(buildSessionMovePatch({ kind: 'project', workingDir: 'awb://epm-platform' }, {})).toEqual({
      workingDir: 'awb://epm-platform',
      remoteHostId: 'awb',
    });
  });

  it('moves to an SSH project and rebinds the host to that box', () => {
    // 只改 workingDir 不改 host = 一条 host 说 awb、路径说 ssh 的行。
    expect(buildSessionMovePatch({ kind: 'project', workingDir: 'ssh://build-box/srv/app' }, {})).toEqual({
      workingDir: 'ssh://build-box/srv/app',
      remoteHostId: 'build-box',
    });
  });

  it('moves to dialogue by pointing at the Server default workspace', () => {
    // 头部菜单曾没换目录,留下一条 dialogue 却指着 `awb://某项目` 的行。
    expect(buildSessionMovePatch({ kind: 'dialogue' }, {})).toEqual({
      workingDir: 'awb://default',
      remoteHostId: 'awb',
    });
  });

  it('leaves a device-link session on its own device when moved to dialogue', () => {
    expect(buildSessionMovePatch({ kind: 'dialogue' }, { deviceLinkDeviceId: 'dev-1' })).toEqual({
      workingDir: '',
    });
  });
});
