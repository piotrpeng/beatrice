/** AWB 产品对话工作区:`default` 或 `awb://default[/…]`。 */
export function isAwbDefaultWorkdir(workdir: string | null | undefined): boolean {
  const raw = (workdir ?? '').trim();
  if (!raw) return false;
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    return (rest.split(/[/\\]/)[0] || '') === 'default';
  }
  return raw === 'default';
}

const MANAGED_DIALOGUE_DIR = /[/\\]\d{4}-\d{2}-\d{2}[/\\]([^/\\]+)[/\\]?$/;

/**
 * 工作目录是否属于「对话」(而非用户项目):无目录、AWB `default`,
 * 或本机老对话的管理目录 `…/YYYY-MM-DD/<sessionId>`(传 sessionId 才判这一种)。
 */
export function isDialogueWorkdir(
  workingDir: string | null | undefined,
  sessionId?: string | null,
): boolean {
  const raw = (workingDir ?? '').trim();
  if (!raw || isAwbDefaultWorkdir(raw)) return true;
  return !!sessionId && MANAGED_DIALOGUE_DIR.exec(raw)?.[1] === sessionId;
}
