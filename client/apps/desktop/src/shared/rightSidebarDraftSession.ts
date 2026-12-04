/**
 * 项目草稿页（新会话还没发消息）的右栏合成 sessionId。
 *
 * 草稿还没有真实会话行，但 RSB store / 布局都以 sessionId 分桶，所以用
 * 「项目 + 工作目录」合成一个桶 id。main 侧按会话读数据的面板（如审查）也靠
 * 它还原出草稿的工作目录，按发送后同一口径去读。
 */

const PREFIX = '__new_maker_project_draft__:';

export interface ProjectDraftRightSidebarTarget {
  workdir: string;
  remoteHostId: string | null;
}

export function makeProjectDraftRightSidebarSessionId(
  workdir: string,
  remoteHostId: string | null = null,
): string {
  // host 编码后不含 ':'，workdir 原样放最后（awb:// / Windows 盘符里都有 ':'）。
  const scope = remoteHostId ? `remote:${encodeURIComponent(remoteHostId)}` : 'local';
  return `${PREFIX}${scope}:${workdir}`;
}

export function isProjectDraftRightSidebarSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith(PREFIX);
}

export function parseProjectDraftRightSidebarSessionId(
  sessionId: string,
): ProjectDraftRightSidebarTarget | null {
  if (!isProjectDraftRightSidebarSessionId(sessionId)) return null;
  const rest = sessionId.slice(PREFIX.length);
  if (rest.startsWith('local:')) {
    const workdir = rest.slice('local:'.length);
    return workdir ? { workdir, remoteHostId: null } : null;
  }
  const match = /^remote:([^:]+):(.+)$/.exec(rest);
  if (!match) return null;
  try {
    return { workdir: match[2], remoteHostId: decodeURIComponent(match[1]) };
  } catch {
    return null;
  }
}
