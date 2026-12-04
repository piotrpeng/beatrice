/**
 * 目标的五段（ADR-0036）：最终目标（标题 + 说明）、改动范围、约束、达成条件、停止条件。
 * 新建弹窗和详情页的「修改目标」共用一套输入。详情页上达成条件和最近一次评估合成一张清单，其余三段折叠在「目标约定」里。
 * 详情页的折叠照任务页：区块（目标约定、工作记录）箭头在标题左边；行里能再展开的（证据、完成审计）整行可点、箭头在行尾。
 */
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Info, XCircle } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { useTimeLabel } from '../components/TimeLabel';
import { ProjectDialog } from '../projects/controls';
import { goalApi } from './goalApi';
import { useGoalErrorText } from './GoalActionBits';
import { type GoalEvaluation, type GoalSectionsDraft, sectionsReady, type TeamGoal } from './model';

export const EMPTY_SECTIONS: GoalSectionsDraft = { title: '', description: '', scope: '', constraints: '', done_when: '', stop_if: '' };

export const sectionsOf = (goal: TeamGoal): GoalSectionsDraft => ({
  title: goal.title,
  description: goal.description,
  scope: goal.scope,
  constraints: goal.constraints,
  done_when: goal.done_when,
  stop_if: goal.stop_if,
});

/** 达成条件单列，其余三段（改动范围、约束、停止条件）在新建时收进「边界」、在详情里收进「目标约定」 */
const FOLDED_SECTIONS = ['scope', 'constraints', 'stop_if'] as const;

/**
 * 五段的输入，按轻重排：最终目标是无框的大标题，说明紧跟（空着只有一行高，打字自动长高）；达成条件只有标题和一个输入框，
 * 怎么写、举例放在灰字里，「判不了」的反例和评估怎么核对放在标题旁的 ⓘ 提示里；改动范围、约束、停止条件收在
 * 「边界（可选）」里，写过任何一段时打开就是展开的。
 */
export function GoalSectionsFields({ value, onChange, autoFocus }: { value: GoalSectionsDraft; onChange: (patch: Partial<GoalSectionsDraft>) => void; autoFocus?: boolean }) {
  const { t } = useTranslation('teamGoals');
  const [bounds, setBounds] = useState(() => FOLDED_SECTIONS.some((key) => value[key].trim()));
  return (
    <div className="space-y-4">
      <div>
        <input
          autoFocus={autoFocus}
          aria-label={t('field.title')}
          placeholder={t('section.objectivePlaceholder')}
          className="w-full bg-transparent py-1 text-lg font-medium outline-none placeholder:text-[var(--chat-input-placeholder-subtle)]"
          maxLength={512}
          value={value.title}
          onChange={(e) => onChange({ title: e.target.value })}
        />
        <textarea
          aria-label={t('field.description')}
          placeholder={t('section.descriptionPlaceholder')}
          rows={1}
          className="mt-1 w-full resize-none bg-transparent text-sm outline-none [field-sizing:content] placeholder:text-[var(--chat-input-placeholder-subtle)]"
          value={value.description}
          onChange={(e) => onChange({ description: e.target.value })}
        />
      </div>

      <section aria-label={t('section.doneTitle')}>
        <h3 className="mb-2 flex items-center gap-1 text-sm font-medium">
          {t('section.doneTitle')}
          <span className="text-[var(--error-fg)]" aria-hidden>
            *
          </span>
          <TeamTip
            text={
              <span className="block max-w-[340px] whitespace-normal">
                {t('section.done_whenHint')}
                <span className="mt-1.5 block opacity-75">{t('section.vagueExample')}</span>
              </span>
            }
          >
            <button type="button" aria-label={t('section.doneHelp')} className="ml-0.5 rounded text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]">
              <Info size={14} aria-hidden />
            </button>
          </TeamTip>
        </h3>
        <p className="mb-1.5 text-12 text-[var(--text-secondary)]">{t('section.done_whenVisible')}</p>
        <Textarea value={value.done_when} onChange={(done_when) => onChange({ done_when })} rows={3} aria-label={t('section.done_when')} placeholder={t('section.done_whenPlaceholder')} />
      </section>

      <section aria-label={t('section.boundsTitle')}>
        <button type="button" aria-expanded={bounds} onClick={() => setBounds((v) => !v)} className="flex w-full items-center gap-2 text-left">
          {bounds ? <ChevronDown size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden /> : <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
          <span className="shrink-0 text-sm font-medium">{t('section.boundsTitle')}</span>
          <span className="min-w-0 truncate text-xs text-[var(--text-tertiary)]">{t('section.boundsSummary')}</span>
        </button>
        {bounds && (
          <div className="mt-2 space-y-3 pl-[22px]">
            {FOLDED_SECTIONS.map((key) => (
              <label key={key} className="block">
                <span className="mb-1 block text-xs">
                  <span className="font-medium">{t(`section.${key}`)}</span>
                  <span className="ml-2 text-[var(--text-tertiary)]">{t(`section.${key}Hint`)}</span>
                </span>
                <Textarea value={value[key]} onChange={(text) => onChange({ [key]: text })} rows={2} aria-label={t(`section.${key}`)} placeholder={t(`section.${key}Placeholder`)} />
              </label>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/** 修改目标的五段：只提交改了的段。 */
export function EditGoalSectionsDialog({ goal, open, onOpenChange, onSaved }: { goal: TeamGoal; open: boolean; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
  const { t } = useTranslation('teamGoals');
  const errorText = useGoalErrorText();
  const [draft, setDraft] = useState<GoalSectionsDraft>(() => sectionsOf(goal));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 只在打开时用当时的目标初始化：目标在推进中会不停刷新（用量、轮次），跟着 goal 重置会冲掉正在改的内容
  const goalRef = useRef(goal);
  goalRef.current = goal;
  useEffect(() => {
    if (!open) return;
    setDraft(sectionsOf(goalRef.current));
    setError('');
  }, [open]);
  const before = sectionsOf(goal);
  const changed = (Object.keys(draft) as (keyof GoalSectionsDraft)[]).filter((k) => draft[k].trim() !== before[k].trim());
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await goalApi.patch(goal.id, Object.fromEntries(changed.map((k) => [k, draft[k].trim()])));
      onOpenChange(false);
      onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ProjectDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('section.editTitle')}
      width={640}
      footer={
        <>
          {error && <span className="mr-auto self-center text-xs text-[var(--error-fg)]">{error}</span>}
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {t('action.cancel')}
          </Button>
          <Button variant="cta" size="md" disabled={!changed.length || !sectionsReady(draft) || busy} loading={busy} onClick={() => void save()}>
            {t('section.save')}
          </Button>
        </>
      }
    >
      <GoalSectionsFields value={draft} onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))} />
    </ProjectDialog>
  );
}

/** 数量胶囊（和子任务区标题旁的那个一样） */
export function CountPill({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span className="rounded-full bg-[var(--surface-hover)] px-2 py-0.5 text-xs tabular-nums text-[var(--text-secondary)]" title={title}>
      {children}
    </span>
  );
}

/** 行尾的展开箭头：收着朝右，展开转向下 */
export function RowChevron({ open }: { open: boolean }) {
  return <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)] transition-transform', open && 'rotate-90')} aria-hidden />;
}

/**
 * 详情页可折叠的区块（目标约定、工作记录），标题行照子任务区：左边箭头、标题、可选数量胶囊、一句摘要；点开才渲染内容。
 */
export function Fold({ title, count, summary, children, className }: {
  title: string;
  count?: number;
  summary?: string;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={title} className={className}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-h-7 max-w-full items-center gap-2 text-left">
        <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)] transition-transform', open && 'rotate-90')} aria-hidden />
        <h2 className="shrink-0 text-sm font-medium">{title}</h2>
        {count != null && <CountPill>{count}</CountPill>}
        {summary && <span className="min-w-0 truncate text-13 text-[var(--text-secondary)]">{summary}</span>}
      </button>
      {open && <div className="pb-2 pl-[22px] pt-2">{children}</div>}
    </section>
  );
}

/** 目标约定：改动范围、约束、停止条件，在标题下面，默认折叠，标题后不写摘要；空的段写「没写」。改在页头「编辑」。 */
export function GoalSectionsView({ goal, className }: { goal: TeamGoal; className?: string }) {
  const { t } = useTranslation('teamGoals');
  return (
    <Fold title={t('section.title')} className={className}>
      <dl className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {FOLDED_SECTIONS.map((key) => (
          <div key={key} className="grid gap-1 px-3 py-2 sm:grid-cols-[96px_minmax(0,1fr)]" data-goal-section={key}>
            <dt className="text-13 text-[var(--text-secondary)]">{t(`section.${key}`)}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm">
              {goal[key].trim() || <span className="text-[var(--text-tertiary)]">{t('section.none')}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </Fold>
  );
}

const ITEM_ICON = {
  met: <CheckCircle2 size={14} className="shrink-0 text-[var(--diff-add-fg)]" aria-hidden />,
  not_met: <XCircle size={14} className="shrink-0 text-[var(--error-fg)]" aria-hidden />,
};

/** 一条达成条件：有证据时整行可点、行尾箭头，证据接在条件下面 */
function EvaluationItemRow({ item }: { item: GoalEvaluation['items'][number] }) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  const head = (
    <>
      {item.met ? ITEM_ICON.met : ITEM_ICON.not_met}
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm">{item.condition}</span>
    </>
  );
  return (
    <li data-met={item.met}>
      {item.evidence ? (
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${item.condition} · ${t('evaluation.evidence')}`}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[var(--surface-hover)]"
        >
          {head}
          <RowChevron open={open} />
        </button>
      ) : (
        <div className="flex items-center gap-2 px-3 py-2">{head}</div>
      )}
      {open && <p className="whitespace-pre-wrap break-words px-3 pb-2 pl-[34px] text-sm text-[var(--text-secondary)]">{item.evidence}</p>}
    </li>
  );
}

/**
 * 达成条件：最近一次评估逐条的结论（点有证据的那条，证据接在下面）；还没评估过就按达成条件一行一条列出，都写「未评估」。
 * 标题旁是满足几条的胶囊和「第几轮评估 · 时间」。结论和总结不在这里写：状态行和进展里评估的那一轮已经有了。
 */
/** 正文「达成条件」一节的锚点，目标右栏「进度」点了滚过来 */
export const GOAL_DONE_WHEN_ID = 'goal-done-when';

export function DoneConditions({ goal, evaluation }: { goal: TeamGoal; evaluation: GoalEvaluation | null }) {
  const { t } = useTranslation('teamGoals');
  const timeLabel = useTimeLabel();
  const items = evaluation?.items ?? [];
  const lines = goal.done_when.split('\n').map((l) => l.trim()).filter(Boolean);
  const met = items.filter((i) => i.met).length;
  return (
    <section id={GOAL_DONE_WHEN_ID} aria-label={t('section.done_when')} className="mt-8 scroll-mt-4" data-testid="goal-evaluation">
      <header className="mb-2 flex min-h-7 flex-wrap items-center gap-x-2 gap-y-0.5">
        <h2 className="text-sm font-medium">{t('section.done_when')}</h2>
        {items.length > 0 && <CountPill title={t('evaluation.progress', { met, total: items.length })}>{`${met} / ${items.length}`}</CountPill>}
        <span className="text-12 text-[var(--text-tertiary)]">
          {evaluation ? (
            <span data-verdict={evaluation.verdict}>{t('evaluation.when', { n: evaluation.iteration, time: timeLabel(evaluation.at) })}</span>
          ) : (
            t('evaluation.none')
          )}
        </span>
      </header>
      <div className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        <ul className="divide-y divide-[var(--border-default)]" aria-label={t('evaluation.items')}>
          {items.length
            ? items.map((item, i) => <EvaluationItemRow key={i} item={item} />)
            : lines.map((line, i) => (
                <li key={i} className="flex items-center gap-2 px-3 py-2">
                  <Circle size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm">{line}</p>
                  <span className="shrink-0 text-13 text-[var(--text-tertiary)]">{t('evaluation.notEvaluated')}</span>
                </li>
              ))}
        </ul>
      </div>
    </section>
  );
}
