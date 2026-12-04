// Modified by the Kwork project.
import { isDefaultDraftSessionTitle, projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import {
  findOrcaLeadSessionIdForWorker,
  formatOrcaWorkerNotificationTitle,
  shouldNotifyOrcaWorkerEvent,
} from '@/features/cc-agent/lib/orcaLeadWorkerAttention';
import { projectIdentityKeyForSession, type ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import { isReviewSessionSource } from '../../shared/sessionSource';

type NotificationSession = {
  id: string;
  title?: string | null;
  source?: unknown;
  orcaRole?: 'lead' | 'worker' | null;
  deviceLinkDeviceId?: string | null;
};

/** Worker 失败与待回复单独通知，完成由 Lead 的轮次通知统一表达。 */
export function resolveSessionEventNotification(
  session: NotificationSession | null,
  kind: 'done' | 'error' | 'needs-reply',
  sources: readonly (readonly NotificationSession[])[],
  unnamedLabel: string,
): { title: string } | null {
  if (isReviewSessionSource(session?.source)) return null;
  const title = projectDraftSessionTitle(session?.title, unnamedLabel);
  if (session?.orcaRole !== 'worker') return { title };
  if (!shouldNotifyOrcaWorkerEvent(kind, session)) return null;
  const leadId = findOrcaLeadSessionIdForWorker(session.id);
  const lead = leadId ? findSessionNotificationSession(leadId, sources) : null;
  return {
    title: formatOrcaWorkerNotificationTitle(
      title,
      lead ? projectDraftSessionTitle(lead.title, unnamedLabel) : null,
    ),
  };
}

/**
 * /review Reviewer tasks are omitted from the ordinary task list and never notify
 * on their own: the result is published to the source task, which is where the
 * user (and the source agent) continues.
 */
export async function isReviewSessionNotificationTarget(sessionId: string): Promise<boolean> {
  const row = await window.electronAPI.localDb.sessions.get(sessionId).catch(() => null);
  return (
    !!row
    && typeof row === 'object'
    && isReviewSessionSource((row as { source?: unknown }).source)
  );
}

/**
 * 从多份会话快照里找出通知要用的会话。
 *
 * 侧栏当前的状态桶(活跃/已归档/全部)在点开通知的那一刻,可能不包含刚完成
 * 的会话——例如切到「已归档」视图时,一个活跃任务完成了。逐个来源找下去
 * (例如无筛选的 `includeArchived: 'all'` 快照),通知标题才能取到真实标题,
 * 而不是「未命名任务」。
 */
export function findSessionNotificationSession<T extends { id: string; title?: unknown }>(
  sessionId: string,
  sources: readonly (readonly T[])[],
): T | null {
  let fallback: T | null = null;
  for (const source of sources) {
    const session = source.find((candidate) => candidate.id === sessionId);
    if (!session) continue;
    fallback ??= session;

    // A stale visible snapshot can still contain the session with its initial
    // placeholder title. Keep looking for a complete snapshot with a title
    // that can be shown in the notification.
    if (
      typeof session.title === 'string'
      && session.title.trim()
      && !isDefaultDraftSessionTitle(session.title)
    ) {
      return session;
    }
  }
  return fallback;
}

/**
 * 角落卡片第一行使用项目显示名，同名目录仍带父目录。
 * 会话不在任何项目下（对话），或找不到会话时返回 null，main 写「个人」。
 */
export function sessionNotificationProject(
  session: Parameters<typeof projectIdentityKeyForSession>[0] | null,
  projects: readonly ProjectNode[],
): string | null {
  const key = session ? projectIdentityKeyForSession(session) : null;
  const project = key ? projects.find((candidate) => candidate.projectKey === key) : undefined;
  return project?.displayName ?? null;
}
