/**
 * 平台写的句子（目标时间线、任务评论）：服务端 content 是英文原文（员工的提示词读的是它），details 是「文案 key + 参数」
 * （server awb_cp/team/platform_text.py 的注释里列了每个 text）。这里按当前语言渲染；没有 details（人写的、老记录解析不了的）
 * 返回 null，调用方照旧显示 content。文案在各自 namespace 的 `platform.*` 下：目标在 teamGoals，任务评论在 teamIssues。
 */
export interface PlatformDetails {
  text: string;
  [param: string]: unknown;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

const str = (v: unknown): string => (v == null ? '' : String(v));
const lines = (...parts: string[]): string => parts.filter(Boolean).join('\n');

/**
 * 有 details.text 就渲染成本地化句子；不认识的 text 也返回 null（退回 content），不会把 key 露给人。
 * `labelStatus` 把任务状态 key 换成界面上的状态名（交接卡住那句要写状态名）。
 */
export function platformSentence(
  t: Translate,
  details: PlatformDetails | null | undefined,
  labelStatus: (key: string) => string = (key) => key,
): string | null {
  if (!details?.text) return null;
  const p = (key: string, options?: Record<string, unknown>) => t(`platform.${key}`, options);
  const d = details;
  switch (d.text) {
    case 'pause.budget':
      return p('pause.budget', { used: str(d.used), budget: str(d.budget) });
    case 'pause.deadline':
      return p('pause.deadline', { due_date: str(d.due_date) });
    case 'pause.stopCondition':
      return lines(p('pause.stopCondition', { condition: str(d.condition) }), str(d.detail));
    case 'pause.evaluationCapped':
      return p('pause.evaluationCapped', { times: str(d.count), summary: str(d.summary) });
    case 'pause.installed':
    case 'pause.doneWhenMissing':
    case 'pause.manual':
      return p(d.text);
    case 'pause.question':
      return p('pause.question', { question: str(d.question) });
    case 'pause.escalated':
      return p('pause.escalated', { summary: str(d.summary) });
    case 'pause.runsFailed':
      return lines(p('pause.runsFailed', { times: str(d.count), failure_reason: str(d.failure_reason) }), str(d.error));
    case 'pause.other':
      return p('pause.other', { reason: str(d.reason) });
    case 'ladder':
      return p('ladder', {
        threshold: str(d.threshold),
        level: str(d.level),
        action: p(`ladderAction.${str(d.level)}`, { defaultValue: '' }),
        why: d.why ? p('ladderWhy', { why: str(d.why) }) : '',
      });
    case 'mergeReviewFailed':
      return lines(p('mergeReviewFailed', { source_branch: str(d.source_branch), target_branch: str(d.target_branch) }),
        str(d.detail));
    case 'escalation':
      return t('platform.escalation', { status: labelStatus(str(d.status)) });
    case 'delegationRecovery':
      return [
        t('platform.delegationRecovery', { failed: str(d.failed_run_id), reason: str(d.reason) }),
        d.error ? t('platform.delegationRecoveryError', { error: str(d.error) }) : '',
        t('platform.delegationRecoverySource', { source: str(d.source_run_id) }),
      ].filter(Boolean).join(' ');
    case 'delegationExhausted':
      return t('platform.delegationExhausted', {
        failed: str(d.failed_run_id), max: str(d.max_attempts), source: str(d.source_run_id),
      });
    default:
      return null;
  }
}
