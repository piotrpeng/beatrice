/**
 * relaunchActivitySummary.ts — 更新重启确认里给用户看的脱敏类别。
 *
 * 忙闲仍由 relaunchBusyActivity 的布尔决定。这里只把已有来源标签翻译成固定类别，
 * 不接收会话 id、路径或提示词。读不全时返回空类别，调用方保留通用警告。
 */
// Modified by the Kwork project.

export const RELAUNCH_ACTIVITY_CATEGORIES = [
  'conversation',
  'background-command',
  'scheduled-task',
  'generation',
  'subtask',
] as const;

export type RelaunchActivityCategory = (typeof RELAUNCH_ACTIVITY_CATEGORIES)[number];

const REASON_CATEGORY: Record<string, RelaunchActivityCategory> = {
  'session-in-turn': 'conversation',
  'background-bash': 'background-command',
  'scheduler-run-running': 'scheduled-task',
  // 插件后台活动也覆盖发邮件、取消等非生成动作，分不清时不能写成生成任务。
  'cindy-slot-async-job': 'generation',
  'claude-background-activity': 'subtask',
};

export interface RelaunchActivitySummary {
  categories: RelaunchActivityCategory[];
}

/**
 * 把已有 reason 标签译成类别。任一标签读不出类别（含探针失败）时整份摘要作废，
 * 避免报一份不完整清单让用户以为只会打断这些。
 */
export function summarizeRelaunchActivity(reasons: readonly string[]): RelaunchActivitySummary {
  const found = new Set<RelaunchActivityCategory>();
  for (const reason of reasons) {
    const category = REASON_CATEGORY[reason];
    if (!category) return { categories: [] };
    found.add(category);
  }
  return { categories: RELAUNCH_ACTIVITY_CATEGORIES.filter((category) => found.has(category)) };
}

const CATEGORY_KEYS: Record<RelaunchActivityCategory, string> = {
  conversation: 'update.banner.activity.conversation',
  'background-command': 'update.banner.activity.backgroundCommand',
  'scheduled-task': 'update.banner.activity.scheduledTask',
  generation: 'update.banner.activity.generation',
  subtask: 'update.banner.activity.subtask',
};

/**
 * 有具体类别时返回各语言的完整警告句；没有时返回 null，调用方继续用通用警告。
 * translate 必须自己替换 {{activities}}。
 */
export function formatRelaunchActivityHint(
  translate: (key: string, vars?: Record<string, string>) => string,
  summary: RelaunchActivitySummary | null,
): string | null {
  if (!summary || summary.categories.length === 0) return null;
  const parts = summary.categories.map((category) => translate(CATEGORY_KEYS[category]));
  const activities =
    parts.length === 1
      ? parts[0]
      : parts.length === 2
        ? parts[0] + translate('update.banner.activityJoinerPair') + parts[1]
        : parts.slice(0, -1).join(translate('update.banner.activityJoiner')) +
          translate('update.banner.activityJoinerLast') +
          parts[parts.length - 1];
  return translate('update.banner.confirmBusyActivities', { activities });
}

/** Renderer 不信任 IPC 形状。缺 busy 布尔时返回 null，由调用方 fail closed。 */
export function normalizeRelaunchActivitySummary(
  value: unknown,
): { busy: boolean; categories: RelaunchActivityCategory[] } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { busy?: unknown; categories?: unknown };
  if (typeof record.busy !== 'boolean') return null;
  const categories = RELAUNCH_ACTIVITY_CATEGORIES.filter(
    (category) => Array.isArray(record.categories) && record.categories.includes(category),
  );
  return { busy: record.busy, categories };
}
