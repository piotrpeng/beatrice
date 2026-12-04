/**
 * useProjectGroups — Sidebar 分组数据 hook
 * ---------------------------------------------------------------------------
 * 包 `groupSessions` 纯函数并用 useMemo 锁结果，避免 render 时重复计算。
 * 只改了标题 / 预览 / 花费这类行内字段时复用上一次分组，只替换受影响的会话引用；
 * 未变的项目节点保持同一引用，ProjectNode 的 memo 不必重建整组会话列表。
 */
// Modified by the Kwork project.

import { useMemo } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import { AWB_REMOTE_HOST_ID } from '../../../../shared/awbProfile';
import { projectIdentityKey } from '../../../../shared/projectKeys';
import {
  parseSshProjectWorkingDir,
  useKnownAwbProjects,
} from '@/hooks/useKnownAwbProjects';
import { useRemoteSshHosts } from '@/hooks/useRemoteSshHosts';
import { type ProjectGroupsResult, type ProjectNode } from '../lib/projectGrouping';
import { createProjectGroupsSelector } from '../lib/projectGroupsSelector';
import { resolveRemoteProjectMachineIdentity } from '../lib/remoteProjectIdentity';

export function useProjectGroups(
  sessions: readonly Session[],
  projectAliases?: ReadonlyMap<string, string>,
  includePinnedInProjects: boolean = false,
  /**
   * Keep projects that currently hold no sessions — freshly added ones, and
   * ones whose conversations were all archived or deleted. A project should
   * only leave the sidebar when the user deletes the project itself.
   *
   * Opt-in: the sidebar wants them, conversation search does not — a project
   * with no conversations has nothing to match.
   */
  includeEmptyProjects: boolean = false,
  /** Result from an earlier call with identical inputs (e.g. no activity filter). */
  equivalentResult?: ProjectGroupsResult,
): ProjectGroupsResult {
  const sshHosts = useRemoteSshHosts();
  const knownProjects = useKnownAwbProjects();
  const selectGroups = useMemo(() => createProjectGroupsSelector(), []);
  const groups = useMemo(
    () =>
      equivalentResult ?? selectGroups(sessions, { projectAliases, includePinnedInProjects }),
    [equivalentResult, selectGroups, sessions, projectAliases, includePinnedInProjects],
  );
  // Preserve untouched project props as well as session props. Weak keys do not
  // retain old grouping generations; machine-directory changes invalidate all.
  const enrichedProjects = useMemo(() => new WeakMap<ProjectNode, ProjectNode>(), [sshHosts]);

  return useMemo(() => {
    if (equivalentResult) return equivalentResult;
    const projects = groups.projects.map((project) => {
      const cached = enrichedProjects.get(project);
      if (cached) return cached;
      const enriched = {
        ...project,
        remoteMachineIdentity: resolveRemoteProjectMachineIdentity(project, sshHosts),
      };
      enrichedProjects.set(project, enriched);
      return enriched;
    });

    // Sidebar projects are derived from sessions, so a project whose
    // conversations were archived or deleted — or one that never had any —
    // would vanish, taking with it the only way to start a new conversation
    // there. Add back every known project that produced no group.
    const seen = new Set(projects.map((p) => p.projectKey));
    for (const entry of includeEmptyProjects ? knownProjects : []) {
      const ssh = parseSshProjectWorkingDir(entry.workingDir);
      const remoteHostId = ssh?.host ?? AWB_REMOTE_HOST_ID;
      const groupingDir = ssh?.dir ?? entry.workingDir;
      const projectKey = projectIdentityKey('remote', groupingDir, remoteHostId);
      if (seen.has(projectKey)) continue;
      seen.add(projectKey);
      projects.push({
        projectKey,
        scope: 'remote',
        workingDir: entry.workingDir,
        remoteHostId,
        deviceLinkDeviceId: null,
        deviceLinkDeviceName: null,
        deviceLinkConnectionStatus: null,
        remoteMachineIdentity: ssh
          ? {
              kind: 'ssh',
              label: entry.host ?? ssh.host,
              detail: entry.hostLabel,
              displayLabel: entry.host ?? ssh.host,
            }
          : null,
        displayName: projectAliases?.get(projectKey) || entry.name,
        segments: 1,
        sessions: [],
        latestActivityAt: '',
      });
    }
    return { ...groups, projects };
  }, [equivalentResult, groups, enrichedProjects, includeEmptyProjects, sshHosts, knownProjects, projectAliases]);
}
