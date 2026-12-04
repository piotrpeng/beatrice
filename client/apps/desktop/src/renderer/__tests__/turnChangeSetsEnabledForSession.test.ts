/**
 * turnChangeSetsEnabledForSession.test.ts
 * ---------------------------------------------------------------------------
 * MessageStream 的逐轮改动卡片(turn-change-set)展示侧判据必须与采集侧(main 的
 * turn-change-set store,按 isAwbBackedSession 口径产出摘要)同一口径。此前这里判
 * isAwbRemoteHostId(窄口径,只认 remoteHostId==='awb'),SSH 项目的 remoteHostId
 * 是具体 host id,于是采集侧已经记下的改动摘要在这里被判成不允许展示 —— 卡片
 * "录了看不到"。直接 import useTurnChangeSets 导出的纯 helper(与
 * findLastUserMessageClientId.test.ts 同款模式)。
 */

import { describe, expect, it } from 'vitest';

import { isTurnChangeSetsEnabledForSession } from '../components/chat/useTurnChangeSets';

describe('isTurnChangeSetsEnabledForSession', () => {
  it('本机会话(remoteHostId=null)允许', () => {
    expect(
      isTurnChangeSetsEnabledForSession('s1', '/Users/dev/project', null, false),
    ).toBe(true);
  });

  it('AWB 会话(remoteHostId=awb)允许', () => {
    expect(
      isTurnChangeSetsEnabledForSession('s1', 'awb://default', 'awb', false),
    ).toBe(true);
  });

  it('SSH 会话(ssh:// 规范形式)必须与本机 / AWB 同样允许 —— 回归 #SSH 改动卡片不可见', () => {
    expect(
      isTurnChangeSetsEnabledForSession('s1', 'ssh://lab-box/srv/app', 'lab-box', false),
    ).toBe(true);
  });

  it('SSH 会话(裸绝对路径 + host 的旧行写法)同样允许', () => {
    expect(
      isTurnChangeSetsEnabledForSession('s1', '/srv/app', 'lab-box', false),
    ).toBe(true);
  });

  it('没有 sessionId 时禁止', () => {
    expect(
      isTurnChangeSetsEnabledForSession(undefined, 'awb://default', 'awb', false),
    ).toBe(false);
  });

  it('device-link 粘滞远程会话默认禁止(exact patch 在该通道 fail closed)', () => {
    expect(
      isTurnChangeSetsEnabledForSession('s1', '/Users/dev/project', null, true),
    ).toBe(false);
  });

  it('device-link 粘滞但底层其实是 AWB 会话时仍然允许', () => {
    expect(
      isTurnChangeSetsEnabledForSession('s1', 'awb://default', 'awb', true),
    ).toBe(true);
  });

  it('device-link 粘滞且底层是 SSH 会话时同样允许(与 AWB 同口径)', () => {
    expect(
      isTurnChangeSetsEnabledForSession('s1', 'ssh://lab-box/srv/app', 'lab-box', true),
    ).toBe(true);
  });
});
