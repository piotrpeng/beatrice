// Modified by the Kwork project.
import { useMemo } from 'react';

import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import {
  extractDisplayName,
  normalizeProjectAliases,
  projectIdentityKey,
  projectIdentityKeyForSession,
} from '@/features/cc-agent/lib/projectGrouping';
import { useProjectAliases } from '@/features/cc-agent/hooks/useProjectAliases';
import { useKnownAwbProjects } from '@/hooks/useKnownAwbProjects';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';
import { isAwbDefaultWorkdir } from '../../shared/awbProfile';
import { awbRequireRemoteWorkspace } from '../../shared/awbProductMode';

export type ProjectPickerEmptyLabelMode = 'generic' | 'dialogue';

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Shared project picker source for creation surfaces.
 *
 * Non-product: persistent recent_workdirs (independent of live sessions).
 * Product mode (AWB): Server workspace_list → awb://<name> rows. AWB projects
 * are excluded from recent_workdirs (remote paths have no host column), so the
 * dropdown must not depend on that table or it always shows "暂无项目".
 *
 * 产品模式下 SSH 项目(`ssh://<host>/<dir>`)也在这份清单里:它同样是 AWB 项目 ——
 * Claude 一样跑在 Server 上,只是多用 kwork_ssh 去操作那台远端机器。凡是问
 * 「这条会话/任务跑在哪个项目」的地方都该看到它,所以并在这一处,不让调用方各自
 * 拼一遍(此前新会话、自动化任务、移动到项目、任务导入各抄了一份构造逻辑)。
 *
 * 注意 SSH 项目只支持 AI 任务:脚本模式 / 前置检查 / 工作副本在调度引擎侧对
 * `ssh://` 是明确拒绝的(代码在那台远端机器上,Server 侧只有空的中转工作区)。
 * 表单要按 isSshProjectWorkdir 把这三项置灰,别让用户建出注定失败的任务。
 *
 * AWB 工作区与 SSH 项目都从 useKnownAwbProjects 这一份共享缓存取(host===null
 * 的行是 AWB 工作区,host 非空的行是 SSH 项目),不再另挂 useAwbWorkspaceProjects
 * 各自发一组 workspace_list + ssh_host_list RPC —— 两边数据本就是同一个源。
 */
export function useProjectPickerOptions(): FolderPickerOption[] {
  const productMode = awbRequireRemoteWorkspace();
  const { entries } = useRecentWorkdirs();
  const knownAwbProjects = useKnownAwbProjects();
  const { aliases } = useProjectAliases();

  return useMemo<FolderPickerOption[]>(() => {
    const projectAliases = normalizeProjectAliases(aliases);
    // AWB / SSH 项目的改名按侧栏同一套项目身份键取:产品模式下 picker 不出本机路径,
    // 本机 workingDir 那套键匹配不到 AWB 工作区与 SSH 项目。
    const aliasFor = (workingDir: string, remoteHostId: string | null): string | null => {
      const projectKey = projectIdentityKeyForSession({
        workingDir,
        remoteHostId,
        deviceLinkDeviceId: undefined,
      });
      if (!projectKey) return null;
      return projectAliases.get(projectKey) ?? null;
    };
    if (productMode) {
      const workspaces = knownAwbProjects
        .filter((project) => !project.host)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map<FolderPickerOption>((project) => ({
          key: `awb:${project.name}`,
          path: `awb://${project.name}`,
          name: aliasFor(project.workingDir, 'awb') ?? project.name,
          description: `awb://${project.name}`,
          awbWorkspace: true,
        }));
      const sshProjects = knownAwbProjects
        .filter((project) => project.host && project.workingDir.startsWith('ssh://'))
        .map<FolderPickerOption>((project) => ({
          key: `ssh:${project.workingDir}`,
          path: project.workingDir,
          name: aliasFor(project.workingDir, project.host) ?? project.name,
          description: project.hostLabel ?? project.host ?? '',
          sshProject: true,
        }));
      return [...workspaces, ...sshProjects];
    }
    const posixAll = entries.map((entry) => toPosixPath(entry.path));
    return entries.map((entry, idx) => {
      const posix = posixAll[idx];
      const { name } = extractDisplayName(posix, posixAll);
      const projectKey = projectIdentityKey('local', entry.path, null);
      const alias = projectAliases.get(projectKey);
      return {
        path: entry.path,
        name: alias ?? name,
        description: posix,
        missing: entry.exists === false,
      };
    });
  }, [productMode, knownAwbProjects, entries, aliases]);
}

export function getProjectPickerDisplayName(
  cwd: string | null | undefined,
  projectOptions: readonly FolderPickerOption[] | undefined,
  deviceLinkDeviceId?: string | null,
): string | null {
  if (!cwd || isAwbDefaultWorkdir(cwd)) return null;
  const normalizedCwd = toPosixPath(cwd);
  const selectedProject = projectOptions?.find((project) => {
    const pathMatches = project.path === cwd || toPosixPath(project.path) === normalizedCwd;
    if (!pathMatches) return false;
    return deviceLinkDeviceId
      ? project.remoteDevice?.deviceId === deviceLinkDeviceId
      : project.remoteDevice === undefined;
  });
  if (selectedProject) return selectedProject.name;
  // AWB logical workdirs: basename after awb://
  if (normalizedCwd.startsWith('awb://')) {
    const rest = normalizedCwd.slice('awb://'.length).replace(/^\/+/, '');
    const name = rest.split('/')[0];
    if (name) return name;
  }
  const parts = normalizedCwd.split('/').filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function getProjectPickerEmptyLabelKey(mode: ProjectPickerEmptyLabelMode): string {
  return mode === 'generic'
    ? 'newChat.folderPicker.dialogueOrSelectProject'
    : 'newChat.folderPicker.dialogue';
}
