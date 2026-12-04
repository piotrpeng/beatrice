// @vitest-environment jsdom

/**
 * A project must survive its conversations. Archiving or deleting the last
 * session used to make the sidebar row disappear, which also removed the only
 * place to start a new conversation in that project — the row should go away
 * only when the user deletes the project itself.
 *
 * Injection is opt-in: conversation search must not surface a project that has
 * no conversations to match.
 */

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  known: [
    {
      workingDir: 'ssh://web-1/srv/app',
      name: '生产部署',
      hostLabel: 'deploy@10.0.0.1',
      host: 'web-1',
    },
    { workingDir: 'awb://demo', name: 'demo', hostLabel: null, host: null },
  ],
}));

vi.mock('@/hooks/useKnownAwbProjects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useKnownAwbProjects')>();
  return {
    ...actual,
    useKnownAwbProjects: () => mocks.known,
    refreshKnownAwbProjects: vi.fn(),
  };
});
vi.mock('@/hooks/useRemoteSshHosts', () => ({ useRemoteSshHosts: () => [] }));

import { useProjectGroups } from '../useProjectGroups';

describe('useProjectGroups — projects with no sessions', () => {
  it('is left out by default, so search results stay conversation-only', () => {
    const { result } = renderHook(() => useProjectGroups([], undefined));
    expect(result.current.projects).toHaveLength(0);
  });

  it('keeps both AWB workspaces and SSH directories when the sidebar asks', () => {
    const { result } = renderHook(() => useProjectGroups([], undefined, false, true));

    expect(result.current.projects.map((p) => [p.projectKey, p.workingDir, p.remoteHostId])).toEqual([
      ['remote:web-1:/srv/app', 'ssh://web-1/srv/app', 'web-1'],
      ['remote:awb:awb://demo', 'awb://demo', 'awb'],
    ]);
  });

  it('labels an SSH project with its machine, and an AWB workspace with none', () => {
    const { result } = renderHook(() => useProjectGroups([], undefined, false, true));
    const [ssh, awb] = result.current.projects;

    expect(ssh.displayName).toBe('生产部署');
    expect(ssh.remoteMachineIdentity?.label).toBe('web-1');
    expect(ssh.remoteMachineIdentity?.displayLabel).toBe('web-1');
    expect(ssh.remoteMachineIdentity?.detail).toBe('deploy@10.0.0.1');
    expect(awb.displayName).toBe('demo');
    expect(awb.remoteMachineIdentity).toBeNull();
  });

  it('sorts empty projects to the bottom rather than to a random position', () => {
    const { result } = renderHook(() => useProjectGroups([], undefined, false, true));
    // No activity yet, so the sort key must still be a usable value.
    for (const project of result.current.projects) {
      expect(project.latestActivityAt).toBe('');
      expect(project.sessions).toEqual([]);
    }
  });
});

describe('useProjectGroups — SSH sessions keep ssh:// workingDir', () => {
  it('merges a bare-path session into the known SSH project row', () => {
    const session = {
      id: 's1',
      userId: 'u',
      title: 'ssh chat',
      workingDir: '/srv/app',
      remoteHostId: 'web-1',
      userSendAt: '2026-04-20T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
      createdAt: '2026-04-20T00:00:00.000Z',
      status: 'active',
      agentKind: 'cc',
      model: 'm',
      effort: 'medium',
      permissionMode: 'default',
      sdkSessionId: null,
      totalTokenUsage: 0,
      totalCostUsd: 0,
      contextTokens: 0,
      contextWindow: 0,
      fastMode: false,
      clearedAt: null,
      pinnedAt: null,
      extraDirs: [],
      _count: { messages: 1 },
    } as const;
    const { result } = renderHook(() =>
      useProjectGroups([session as never], undefined, false, true),
    );
    const ssh = result.current.projects.find((p) => p.remoteHostId === 'web-1');
    expect(ssh?.projectKey).toBe('remote:web-1:/srv/app');
    expect(ssh?.workingDir).toBe('ssh://web-1/srv/app');
    expect(ssh?.sessions).toHaveLength(1);
  });
});
