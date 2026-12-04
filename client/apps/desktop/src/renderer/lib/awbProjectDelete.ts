import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { projectIdentityKey } from '@/features/cc-agent/lib/projectGrouping';
import { removeInboxProjectSelection } from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';
/**
 * awbProjectDelete —— 删除 AWB 项目（Server 工作区）。
 *
 * 一次删除包含两侧：
 *   1. Server：`awb:workspace-delete` 删掉工作区目录和账本行（不可恢复）。
 *   2. 本地：把绑定该工作区的会话软删（status='deleted'），否则侧栏会留下一堆
 *      指向已消失工作区的只读会话。
 *
 * Server 侧删除成功后本地清理即使失败也不回滚 —— 工作区已经没了，本地残留的
 * 会话行按「工作区不存在」走只读路径，不会误写。
 *
 * E11d：本地软删走 Main 的批量事务（`localDb.sessions.softDeleteByWorkspace`），
 * 按 (remoteHostId='awb', workingDir 前缀 `awb://<name>`) 一条事务软删**全部**命中
 * 行并返回确切 id 集合。旧实现靠 renderer 先 list(1000) 再逐个 patch——超过 1000
 * 条会话的工作区永远漏删，且上千次 IPC 逐个打。SSH 项目与其他 AWB 工作区天然
 * 隔离：WHERE 同时带 host 与带边界的前缀（`awb://demo` 不命中 `awb://demo2`）。
 */

import { AWB_REMOTE_HOST_ID } from '../../shared/awbProfile';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import { discardDraft as discardComposerDraft } from '@/lib/composerDraftStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { cleanupSessionLayoutPrefs } from '@/lib/sessionLayoutPrefs';

const log = createLogger('awbProjectDelete');

/** 兜底工作区：Server 也拒绝删，UI 直接不给入口。 */
export const AWB_PROTECTED_WORKSPACE_NAMES: readonly string[] = ['default'];

/** `awb://foo` / `awb://foo/bar` → `foo`；非 AWB 路径返回空串。 */
export function awbWorkspaceNameFromWorkingDir(workingDir: string | null | undefined): string {
  const raw = (workingDir ?? '').trim();
  if (!raw.startsWith('awb://')) return '';
  return raw.slice('awb://'.length).replace(/^\/+/, '').split(/[/\\]/)[0] || '';
}

/** 该工作区是否允许用户删除（`default` 不可删）。 */
export function isAwbWorkspaceDeletable(name: string | null | undefined): boolean {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return false;
  return !AWB_PROTECTED_WORKSPACE_NAMES.includes(trimmed);
}

/** 属于该工作区的会话（含归档，不含已删）。 */
export function selectAwbWorkspaceSessions(
  sessions: readonly Session[],
  workspaceName: string,
): Session[] {
  const target = workspaceName.trim();
  if (!target) return [];
  return sessions.filter(
    (s) =>
      s.status !== 'deleted' &&
      s.remoteHostId === AWB_REMOTE_HOST_ID &&
      awbWorkspaceNameFromWorkingDir(s.workingDir) === target,
  );
}

/**
 * 对齐内存清理范围：Main 按前缀返回的 id 是权威集合，无条件纳入；侧栏内存各
 * filter 桶（含置顶后尚未重拉的行）可能与 DB 窗口不一致，其中属于该工作区的
 * 行也纳入清理。内存行逐个尽力而为，个别失败不影响软删结果。
 */
function collectCleanupSessionIds(
  deletedSessionIds: readonly string[],
  workspaceName: string,
): string[] {
  const ids = new Set<string>(deletedSessionIds);
  for (const filter of ['all', 'active', 'archived'] as const) {
    const cached = sessionsStore.getByFilter(filter);
    if (!cached) continue;
    for (const session of selectAwbWorkspaceSessions(cached, workspaceName)) {
      ids.add(session.id);
    }
  }
  return [...ids];
}

export interface DeleteAwbProjectResult {
  /** 本地被软删的会话 id —— 调用方据此决定是否要跳离当前页面。 */
  removedSessionIds: string[];
}

/**
 * 删除一个 AWB 项目。调用方负责二次确认与「运行中会话」拦截。
 *
 * @throws Server 删除失败或本地批量软删不可用/失败时抛出。
 */
export async function deleteAwbProject(workspaceName: string): Promise<DeleteAwbProjectResult> {
  const name = workspaceName.trim();
  if (!name) throw new Error('workspace name required');
  if (!isAwbWorkspaceDeletable(name)) throw new Error(`workspace ${name} cannot be deleted`);

  const api = window.electronAPI?.awb;
  const localDbSessions = window.electronAPI?.localDb?.sessions;
  if (!api?.workspaceDelete) throw new Error('Cannot connect to the Kwork service');
  if (!localDbSessions?.softDeleteByWorkspace) {
    throw new Error('localDb bulk soft-delete unavailable');
  }

  // Server 先删（不可恢复）；随后本地批量软删：一条事务，无数量上限。DB 行由
  // Main 逐行广播 sessions:patched 并调度 worktree 回收（与单条删除同副作用）。
  const owner = getDataOwnerGeneration();
  await api.workspaceDelete({ name, confirmName: name });
  if (isDataOwnerGenerationCurrent(owner)) {
    const path = `awb://${name}`;
    removeInboxProjectSelection(owner.dataOwnerId, [
      projectIdentityKey('remote', path, AWB_REMOTE_HOST_ID),
      projectIdentityKey('local', path, null),
    ]);
  }

  let deletedSessionIds: string[];
  try {
    const result = await localDbSessions.softDeleteByWorkspace({
      remoteHostId: AWB_REMOTE_HOST_ID,
      workingDirPrefix: `awb://${name}`,
    });
    deletedSessionIds = result.deletedSessionIds;
  } catch (err) {
    log.warn('local bulk session soft-delete after workspace delete failed', {
      workspace: name,
      err,
    });
    throw err;
  }

  // 内存侧清理（查询缓存、乐观 patch、草稿、布局偏好）：按 Main 返回的确切 id
  // 与侧栏内存桶的并集逐个尽力而为，个别失败不影响软删结果。
  const doomed = collectCleanupSessionIds(deletedSessionIds, name);
  const removedSessionIds: string[] = [];
  for (const sessionId of doomed) {
    try {
      makerChatStore.closeSessionQuery(sessionId);
      sessionsStore.patchLocal(sessionId, { status: 'deleted' });
      makerChatStore.purgeSession(sessionId);
      discardComposerDraft(sessionId);
      cleanupSessionLayoutPrefs(sessionId);
      removedSessionIds.push(sessionId);
    } catch (err) {
      log.warn('local session cleanup after workspace delete failed', {
        sessionId,
        err,
      });
    }
  }

  return { removedSessionIds };
}
