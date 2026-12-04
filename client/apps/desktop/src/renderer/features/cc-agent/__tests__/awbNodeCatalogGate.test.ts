/**
 * 「哪些会话不该被本机 provider 门禁拦」必须两处同口径。
 *
 * 症状:AWB 产品模式下打开一个 `ssh://host/dir` 项目的会话发消息,弹「当前模型没有
 * 可用来源」。原因是会话视图的放行判据只认 `remoteHostId === 'awb'`,而 SSH 项目的
 * remoteHostId 是主机名 —— 它同样跑在 Server 上(Server 建 scratch 工作区、走同一份
 * 额度),本机 provider catalog 在产品模式下是空的,于是必然判成 no-source。
 *
 * 草稿路由(NewMakerDraftRoute 的 usesAwbNodeCatalog)一直是对的,会话视图漏了 SSH
 * 那一半。这里把两处的源码锁在一起,防止再次分叉。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  isAwbBackedSession,
  isAwbRemoteHostId,
  reconstructSshProjectWorkingDir,
} from '../../../../shared/awbProfile';

const sessionViewSource = readFileSync(
  resolve(__dirname, '..', 'CCAgentSessionView.tsx'),
  'utf8',
);
const draftRouteSource = readFileSync(
  resolve(__dirname, '..', 'NewMakerDraftRoute.tsx'),
  'utf8',
);

/** 两处判据共同表达的那件事,用真实 helper 复算一遍。 */
function serverBacked(workingDir: string, remoteHostId: string): boolean {
  return (
    isAwbRemoteHostId(remoteHostId) ||
    reconstructSshProjectWorkingDir(workingDir, remoteHostId) !== null
  );
}

describe('awb node-catalog gate', () => {
  it('counts ssh:// projects as Server-backed, not just remoteHostId=awb', () => {
    expect(serverBacked('awb://epm-platform', 'awb')).toBe(true);
    expect(serverBacked('ssh://测试服务器/home/dev', '测试服务器')).toBe(true);
    // 裸绝对路径 + 主机名是老会话行的写法,同样是 SSH 项目。
    expect(serverBacked('/home/dev', '测试服务器')).toBe(true);
    // 本机会话(无 host)仍走本机门禁。
    expect(serverBacked('C:/code/app', '')).toBe(false);
  });

  it('shared isAwbBackedSession also covers awb:// rows whose remoteHostId drifted', () => {
    expect(isAwbBackedSession('awb://web', 'web-1')).toBe(true);
    expect(isAwbBackedSession('ssh://测试服务器/home/dev', '测试服务器')).toBe(true);
    expect(isAwbBackedSession('/home/dev', '测试服务器', 'device-1')).toBe(false);
  });

  it('gates the session view on the wider predicate, not remoteHostId alone', () => {
    // 发送门禁
    expect(sessionViewSource).toContain('if (!remoteDeviceId && !usesAwbNodeCatalog) {');
    // 「零可用模型 → 去连接供应商」引导条
    expect(sessionViewSource).toContain('{!remoteDeviceId && !usesAwbNodeCatalog && (');
    // 判据本身用共享的 isAwbBackedSession(awb:// 与 ssh:// 都算)。
    expect(sessionViewSource).toMatch(
      /const awbBackedSession =[\s\S]{0,200}?isAwbBackedSession\(/,
    );
    expect(sessionViewSource).toContain('const usesAwbNodeCatalog = awbBackedSession;');
  });

  it('feeds the Server catalog to context-window resolution for ssh:// sessions too', () => {
    // 圆环 / 占用提醒 / 压缩确认框 / 切模型后的窗口都要用 Server 目录,不只 remoteHostId=awb。
    expect(sessionViewSource).not.toMatch(/awbModels: isAwbSession/);
    expect(sessionViewSource.match(/awbModels: usesAwbNodeCatalog \?/g)).toHaveLength(2);
    expect(sessionViewSource).toContain('const awbWindow = usesAwbNodeCatalog');
  });

  it('keeps the draft route predicate covering ssh:// too', () => {
    expect(draftRouteSource).toMatch(
      /const usesAwbNodeCatalog =[\s\S]{0,200}?isSshRemoteProjectDraft/,
    );
  });
});
