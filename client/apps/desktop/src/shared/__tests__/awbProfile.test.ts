import { describe, expect, it } from 'vitest';
import {
  awbAttachmentWorkdir,
  awbServerWorkdir,
  isAwbBackedSession,
  isAwbBackedWorkdir,
  parseAwbWorkdirParts,
  parseSshProjectWorkingDir,
  reconstructSshProjectWorkingDir,
  sshProjectBasename,
  sshProjectDisplayName,
  sshScratchWorkspaceName,
  type AwbPublicSnapshot,
} from '../awbProfile';

describe('awbProfile renderer boundary', () => {
  it('contains identity and expiry metadata without endpoints or credentials', () => {
    const snapshot: AwbPublicSnapshot = {
      configured: true,
      user: 'user-1',
      operator: 'alice',
      displayName: 'Alice',
      nodeId: 'node-1',
      controlPlaneUrl: 'http://kwork.example.com',
      nodeExpiresAt: 200,
      lastOkAt: null,
      lastError: null,
      offline: false,
    };
    expect(Object.keys(snapshot).sort()).toEqual([
      'configured',
      'controlPlaneUrl',
      'displayName',
      'lastError',
      'lastOkAt',
      'nodeExpiresAt',
      'nodeId',
      'offline',
      'operator',
      'user',
    ]);
    expect(JSON.stringify(snapshot)).not.toMatch(/token|secret|nodeUrl/i);
  });

  it('splits workspace and worktree relative path', () => {
    expect(parseAwbWorkdirParts('awb://ws/.cindy-worktrees/pensive-lederberg')).toEqual({
      workspace: 'ws',
      rel: '.cindy-worktrees/pensive-lederberg',
    });
    expect(parseAwbWorkdirParts('awb://ws')).toEqual({ workspace: 'ws', rel: '' });
    expect(parseAwbWorkdirParts('')).toEqual({ workspace: 'default', rel: '' });
  });

  it('rebuilds ssh:// cwd from a host id and a bare remote path', () => {
    expect(parseSshProjectWorkingDir('ssh://测试服务器/home/dev')).toEqual({
      host: '测试服务器',
      dir: '/home/dev',
    });
    expect(reconstructSshProjectWorkingDir('/home/dev', '测试服务器')).toBe(
      'ssh://测试服务器/home/dev',
    );
    expect(reconstructSshProjectWorkingDir('ssh://测试服务器/home/dev/', '测试服务器')).toBe(
      'ssh://测试服务器/home/dev',
    );
    expect(reconstructSshProjectWorkingDir('awb://demo', 'awb')).toBeNull();
    expect(reconstructSshProjectWorkingDir('/home/dev', 'awb')).toBeNull();
    expect(reconstructSshProjectWorkingDir('/home/dev', 'host-a', 'device-1')).toBeNull();
    expect(sshScratchWorkspaceName('ssh://测试服务器/home/dev')).toMatch(/^ssh-/);
    expect(parseSshProjectWorkingDir('awb://demo')).toBeNull();
    expect(parseSshProjectWorkingDir('ssh://web-1/srv/app')).toEqual({
      host: 'web-1',
      dir: '/srv/app',
    });
  });

  // 与 maker-ipc/register.ts 的路由判据同口径:这两类会话都跑在 Server 的 cc-mgr 上,
  // 共用同一份 Claude 订阅额度(右栏与订阅 chip 据此放行)。
  it('treats awb:// workspaces and ssh:// projects as Server-hosted sessions', () => {
    expect(isAwbBackedSession('awb://demo', 'awb')).toBe(true);
    expect(isAwbBackedSession('ssh://web-1/srv/app', 'web-1')).toBe(true);
    expect(isAwbBackedSession('/srv/app', 'web-1')).toBe(true);
    expect(isAwbBackedSession('C:\\Work\\repo', null)).toBe(false);
    expect(isAwbBackedSession(null, null)).toBe(false);
    expect(isAwbBackedSession('/srv/app', 'web-1', 'device-1')).toBe(false);
  });

  // 两种前缀必须同等成立:`ssh://` 一直是按 workingDir 判的,`awb://` 从前只认
  // remoteHostId —— 调用方漏带就整条会话被当成本机。实测过的代价:改动集在
  // dispatch 时按"远程会话"被清掉,codex 的 turn_diff 落不了库且不报错。
  it('treats a bare awb:// workingDir as Server-hosted even without remoteHostId', () => {
    expect(isAwbBackedSession('awb://demo', undefined)).toBe(true);
    expect(isAwbBackedSession('awb://demo', null)).toBe(true);
    expect(isAwbBackedSession('awb://demo/.cindy-worktrees/wt', null)).toBe(true);
    expect(isAwbBackedSession('ssh://web-1/srv/app', null)).toBe(true);
    // device-link 仍然一票否决,放宽前缀不能把它带进来
    expect(isAwbBackedSession('awb://demo', null, 'device-1')).toBe(false);
    // 本机路径不受影响
    expect(isAwbBackedSession('/home/dev/repo', null)).toBe(false);
    expect(isAwbBackedSession('C:\\Work\\repo', null)).toBe(false);
  });

  // 附件跟着 Claude 的真实 cwd 走:ssh:// 项目的 Claude 跑在 Server 的 scratch
  // 工作区里,附件传到远端主机反而 Read 不到。
  it('routes SSH project attachments to the scratch workspace', () => {
    expect(awbAttachmentWorkdir('ssh://web-1/srv/app', 'web-1')).toBe(
      `awb://${sshScratchWorkspaceName('ssh://web-1/srv/app')}`,
    );
    // 老会话行只存了裸路径 + host id,同样要映射到同一个工作区。
    expect(awbAttachmentWorkdir('/srv/app', 'web-1')).toBe(
      awbAttachmentWorkdir('ssh://web-1/srv/app', 'web-1'),
    );
    expect(awbAttachmentWorkdir('awb://demo', 'awb')).toBe('awb://demo');
    expect(awbAttachmentWorkdir('awb://ws/.cindy-worktrees/x', 'awb')).toBe(
      'awb://ws/.cindy-worktrees/x',
    );
    expect(awbAttachmentWorkdir('C:\\Work\\repo', null)).toBeNull();
    expect(awbAttachmentWorkdir('/srv/app', 'web-1', 'device-1')).toBeNull();
  });

  /**
   * 调度任务、skill 扫描这些地方手上只有一个 workdir 字符串。只认 `awb://` 前缀
   * 会把 ssh:// 项目当本机路径,拿去做本地 FS / git 操作必然落空(实际表现是脚本
   * 跑到用户自己电脑上、工作副本报「不是 git 仓库」)。
   */
  it('treats both awb:// and ssh:// workdirs as Server-side', () => {
    expect(isAwbBackedWorkdir('awb://demo')).toBe(true);
    expect(isAwbBackedWorkdir('  ssh://web-1/srv/app ')).toBe(true);
    expect(isAwbBackedWorkdir('/home/dev/app')).toBe(false);
    expect(isAwbBackedWorkdir('C:\\Work\\repo')).toBe(false);
    expect(isAwbBackedWorkdir(null)).toBe(false);
  });

  it('maps a workdir to its Server workspace, keeping ssh hosts apart', () => {
    expect(awbServerWorkdir('awb://demo/sub')).toBe('awb://demo/sub');
    const a = awbServerWorkdir('ssh://web-1/srv/app');
    const b = awbServerWorkdir('ssh://web-2/srv/app');
    expect(a).toBe(`awb://${sshScratchWorkspaceName('ssh://web-1/srv/app')}`);
    expect(a).not.toBe(b);
    // 本机路径没有对应的 Server 工作区。
    expect(awbServerWorkdir('/home/dev/app')).toBeNull();
    expect(awbServerWorkdir('')).toBeNull();
  });

  it('defaults an SSH project label to the last path segment', () => {
    expect(sshProjectBasename('/home/dev/epm-platform')).toBe('epm-platform');
    expect(sshProjectBasename('/home/dev/epm-platform/')).toBe('epm-platform');
    expect(sshProjectBasename('/')).toBe('/');
    expect(sshProjectDisplayName('/home/dev/app', '/home/dev/app')).toBe('app');
    expect(sshProjectDisplayName('生产部署', '/home/dev/app')).toBe('生产部署');
  });
});
