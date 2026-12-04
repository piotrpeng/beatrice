/**
 * 新建目标：五段（最终目标、达成条件，边界里的改动范围、约束、停止条件）+ 底部一排属性：负责人、截止日、
 * 额度上限（行内数字框，留空就是不限，默认留空）。最终目标、达成条件、负责人必填；建好立即开工，达成由独立的 AI 评估逐条核对（ADR-0036）。
 */
import { Coins } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { teamApi } from '../api';
import { TeamTip } from '../components/TeamTip';
import { DateChip } from '../issues/pickers';
import { ProjectDialog } from '../projects/controls';
import { useGoalErrorText } from './GoalActionBits';
import { OwnerPicker } from './GoalBits';
import { EMPTY_SECTIONS, GoalSectionsFields } from './GoalSections';
import {
  budgetValue,
  type GoalSectionsDraft,
  sectionsReady,
  type TeamGoal,
  validBudget,
} from './model';

export function CreateGoalDialog({
  open,
  onOpenChange,
  spaceId,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  onCreated: (goal: TeamGoal) => void;
}) {
  const { t } = useTranslation('teamGoals');
  const errorText = useGoalErrorText();
  const [sections, setSections] = useState<GoalSectionsDraft>(EMPTY_SECTIONS);
  const [owner, setOwner] = useState('');
  const [budget, setBudget] = useState('');
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setSections(EMPTY_SECTIONS);
    setOwner('');
    setBudget('');
    setDueDate(null);
    setError('');
  }, [open]);

  const canCreate = sectionsReady(sections) && !!owner && validBudget(budget) && !busy;

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError('');
    const at = owner.indexOf(':');
    try {
      const goal = await teamApi.post<TeamGoal>(`/team/v1/spaces/${spaceId}/goals`, {
        ...Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.trim()])),
        owner_type: owner.slice(0, at),
        owner_id: owner.slice(at + 1),
        due_date: dueDate,
        token_budget: budgetValue(budget),
      });
      onOpenChange(false);
      onCreated(goal);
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
      title={t('create.title')}
      width={640}
      footer={
        <>
          {error && <span className="mr-auto self-center text-xs text-[var(--error-fg)]">{error}</span>}
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {t('action.cancel')}
          </Button>
          <Button variant="cta" size="md" disabled={!canCreate} loading={busy} onClick={() => void submit()}>
            {t('action.create')}
          </Button>
        </>
      }
    >
      <GoalSectionsFields value={sections} onChange={(patch) => setSections((d) => ({ ...d, ...patch }))} autoFocus />

      <div className="mt-4 flex flex-wrap items-center gap-1 border-t border-[var(--border-default)] pt-2">
        <OwnerPicker value={owner} onChange={setOwner} />
        <DateChip label={t('field.dueDate')} value={dueDate} onChange={setDueDate} />
        {/* 额度照新建任务的「阶段」做成行内数字框：一直看得见，点了就改 */}
        <TeamTip text={t('create.budgetHint')}>
          <label className="flex h-7 items-center gap-1.5 rounded-md px-1.5 text-sm hover:bg-[var(--surface-hover)]">
            <Coins className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" aria-hidden />
            <input
              type="number"
              min={1}
              max={1e15}
              aria-label={t('field.tokenBudget')}
              placeholder={t('budget.unlimited')}
              className="w-24 bg-transparent tabular-nums outline-none"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
            />
            <span className="text-[var(--text-tertiary)]">tokens</span>
          </label>
        </TeamTip>
      </div>
    </ProjectDialog>
  );
}
