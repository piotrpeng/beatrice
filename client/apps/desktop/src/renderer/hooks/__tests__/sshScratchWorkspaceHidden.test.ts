/**
 * `ssh://host/dir` 项目在 Server 上有一个 scratch 工作区(Claude 真正的 cwd),它会出现
 * 在 `workspace_list` 里。它是管道,不是用户建的项目 —— 新建一个 SSH 项目后侧栏不该
 * 跟着冒出一个同源的 awb 项目行。
 */

import { describe, expect, it } from 'vitest';

import { sshScratchWorkspaceNames } from '../useKnownAwbProjects';
import { parseAwbWorkspaceListResult } from '../useAwbWorkspaceProjects';

const HOSTS = {
  result: {
    hosts: [
      {
        id: '测试服务器',
        user: 'dev',
        host: '10.0.0.9',
        projects: [{ name: 'dev', dir: '/home/dev' }],
      },
    ],
  },
};

describe('ssh scratch workspace is hidden from project lists', () => {
  it('derives the exact scratch name from the ssh project list', () => {
    expect(sshScratchWorkspaceNames(HOSTS)).toEqual(new Set(['ssh-home-dev']));
  });

  it('tolerates a missing / malformed ssh_host_list', () => {
    expect(sshScratchWorkspaceNames(null)).toEqual(new Set());
    expect(sshScratchWorkspaceNames({ result: {} })).toEqual(new Set());
  });

  it('drops the scratch workspace but keeps look-alike names the user made', () => {
    expect(
      parseAwbWorkspaceListResult(
        {
          result: {
            workspaces: [{ name: 'ssh-home-dev' }, { name: 'ssh-home-devtools' }, { name: 'zeta' }],
          },
        },
        sshScratchWorkspaceNames(HOSTS),
      ),
    ).toEqual(['ssh-home-devtools', 'zeta']);
  });
});
