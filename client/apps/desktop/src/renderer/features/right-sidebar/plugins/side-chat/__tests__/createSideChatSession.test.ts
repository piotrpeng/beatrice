/**
 * 辅助对话的字段继承规则。
 *
 * 重点是 AWB 项目(`awb://`)与 SSH 项目(`ssh://`)必须同样被覆盖 —— 两者都是
 * AWB-backed 会话,漏掉后者的典型失败方式不是报错,是静默把工作目录解析错。
 * 这里的防线很直接:工作目录原样照抄,不解析。
 */

import { describe, expect, it } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import {
  DESKTOP_VISIBLE_SESSION_SOURCES,
  SESSION_SOURCES,
} from '../../../../../../shared/sessionSource';
import { sideChatCreateBodyFrom } from '../createSideChatSession';

function makeHost(overrides: Partial<Session> = {}): Session {
  return {
    id: 'host-1',
    userId: 'u1',
    title: '主任务',
    workingDir: 'awb://demo-workspace',
    model: 'claude-opus-5',
    effort: 'medium',
    permissionMode: 'bypassPermissions',
    providerId: 'awb',
    sdkSessionId: 'sdk-1',
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 200_000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'cc',
    extraDirs: [],
    remoteHostId: 'awb',
    createdAt: '2026-08-29T00:00:00.000Z',
    updatedAt: '2026-08-29T00:00:00.000Z',
    ...overrides,
  } as Session;
}

describe('sideChatCreateBodyFrom', () => {
  it('标成 side-chat 并指回宿主，才不会出现在左侧任务列表里', () => {
    const body = sideChatCreateBodyFrom(makeHost());

    expect(body.source).toBe('side-chat');
    expect(body.parentSessionId).toBe('host-1');
    // 侧栏 / 搜索 / 最近任务都按这份白名单过滤，side-chat 必须在外面。
    expect(DESKTOP_VISIBLE_SESSION_SOURCES).not.toContain('side-chat');
    expect(SESSION_SOURCES).toContain('side-chat');
  });

  it('AWB 项目：工作目录、远端标识与模型配置照抄宿主', () => {
    const body = sideChatCreateBodyFrom(makeHost());

    expect(body.workingDir).toBe('awb://demo-workspace');
    expect(body.remoteHostId).toBe('awb');
    expect(body.model).toBe('claude-opus-5');
    expect(body.permissionMode).toBe('bypassPermissions');
    expect(body.providerId).toBe('awb');
    expect(body.agentKind).toBe('cc');
  });

  it('SSH 项目：ssh:// 工作目录原样带过去，不被当成本机路径解析', () => {
    const body = sideChatCreateBodyFrom(
      makeHost({ workingDir: 'ssh://build-box/srv/app', remoteHostId: 'build-box' }),
    );

    expect(body.workingDir).toBe('ssh://build-box/srv/app');
    expect(body.remoteHostId).toBe('build-box');
  });

  it('附加引用目录复制成新数组，改辅助对话不会动到宿主', () => {
    const host = makeHost({ extraDirs: ['/ref/a', '/ref/b'] });
    const body = sideChatCreateBodyFrom(host);

    expect(body.extraDirs).toEqual(['/ref/a', '/ref/b']);
    expect(body.extraDirs).not.toBe(host.extraDirs);
  });

  it('宿主没有工作目录（纯对话任务）时不编一个出来', () => {
    const body = sideChatCreateBodyFrom(
      makeHost({ workingDir: null, remoteHostId: null }),
    );

    expect('workingDir' in body).toBe(false);
    expect('remoteHostId' in body).toBe(false);
  });

  it('计划模式跟随宿主，不擅自打开或关掉', () => {
    expect(sideChatCreateBodyFrom(makeHost({ planModeEnabled: true })).planModeEnabled).toBe(true);
    expect('planModeEnabled' in sideChatCreateBodyFrom(makeHost())).toBe(false);
  });
});
