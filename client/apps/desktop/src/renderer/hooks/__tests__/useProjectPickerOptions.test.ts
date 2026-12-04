// @vitest-environment jsdom

/**
 * useProjectPickerOptions — 产品模式下 AWB 工作区与 SSH 项目都要出现在同一份
 * 选择器清单里(两者都读同一份 useKnownAwbProjects 缓存,不再各自拼一遍)。
 */

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../shared/awbProductMode', () => ({
  awbRequireRemoteWorkspace: () => true,
}));

vi.mock('@/hooks/useRecentWorkdirs', () => ({
  useRecentWorkdirs: () => ({ entries: [], isLoading: false, error: null, refresh: vi.fn() }),
}));

const knownProjects = vi.hoisted(() => [
  { workingDir: 'awb://alpha', name: 'alpha', hostLabel: null, host: null },
  {
    workingDir: 'ssh://box-1/srv/app',
    name: 'app',
    hostLabel: 'user@box-1',
    host: 'box-1',
  },
]);

vi.mock('@/hooks/useKnownAwbProjects', () => ({
  useKnownAwbProjects: () => knownProjects,
}));

const aliasState = vi.hoisted(() => ({ aliases: new Map<string, string>() }));
vi.mock('@/features/cc-agent/hooks/useProjectAliases', () => ({
  useProjectAliases: () => ({ aliases: aliasState.aliases, updateAlias: vi.fn() }),
}));

import { projectIdentityKeyForSession } from '@/features/cc-agent/lib/projectGrouping';
import { useProjectPickerOptions } from '../useProjectPickerOptions';

describe('useProjectPickerOptions — product mode', () => {
  it('lists both an awb:// workspace row and a ssh:// project row from the shared known-projects cache', () => {
    const { result } = renderHook(() => useProjectPickerOptions());

    const awbRow = result.current.find((o) => o.path === 'awb://alpha');
    expect(awbRow).toMatchObject({ key: 'awb:alpha', name: 'alpha', awbWorkspace: true });

    const sshRow = result.current.find((o) => o.path === 'ssh://box-1/srv/app');
    expect(sshRow).toMatchObject({
      key: 'ssh:ssh://box-1/srv/app',
      name: 'app',
      description: 'user@box-1',
      sshProject: true,
    });

    expect(result.current).toHaveLength(2);
  });

  it('shows the sidebar alias for AWB workspaces and SSH projects', () => {
    const key = (workingDir: string, remoteHostId: string) =>
      projectIdentityKeyForSession({ workingDir, remoteHostId, deviceLinkDeviceId: undefined })!;
    aliasState.aliases = new Map([
      [key('awb://alpha', 'awb'), '阿尔法'],
      [key('ssh://box-1/srv/app', 'box-1'), '线上服务'],
    ]);
    try {
      const { result } = renderHook(() => useProjectPickerOptions());
      expect(result.current.find((o) => o.path === 'awb://alpha')?.name).toBe('阿尔法');
      expect(result.current.find((o) => o.path === 'ssh://box-1/srv/app')?.name).toBe('线上服务');
    } finally {
      aliasState.aliases = new Map();
    }
  });
});
