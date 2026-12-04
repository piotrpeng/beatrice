/**
 * 目标的小件：状态图标、「已暂停」标、负责人选择器（数字员工 / 小队）、任务属性栏里的「所属目标」选择器。
 */
import { CircleUser, PauseCircle, Target } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import type { TeamStatus } from '../issues/types';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { OptionsPicker, PropertyButton, type PickerOption } from '../issues/pickers';
import { GOAL_STATUS_LOOK, type GoalStatus, useGoals } from './model';

export function GoalStatusIcon({ status, className }: { status: GoalStatus; className?: string }) {
  const look = GOAL_STATUS_LOOK[status];
  // 只借状态圈的形状和颜色（待检查画 3/4 圈要 key）
  return <StatusIcon status={{ key: look.key, category: look.category, color: look.color } as TeamStatus} className={className} />;
}

/** 暂停：和「等你处理」同一个橙，不是错误。在等 / 卡住的也算（isHalted）。 */
export function GoalPausedTag({ className }: { className?: string }) {
  const { t } = useTranslation('teamGoals');
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-[var(--warning-bg-soft)] px-1.5 text-xs font-medium text-[var(--warning-fg)]',
        className,
      )}
      data-testid="goal-paused-tag"
    >
      <PauseCircle className="h-3 w-3" aria-hidden />
      {t('wait.paused')}
    </span>
  );
}

/** 目标负责人：数字员工或小队；值是 `employee:<id>` / `squad:<id>`，空串 = 没选。 */
export function OwnerPicker({ value, onChange }: { value: string; onChange: (key: string) => void }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const options: PickerOption[] = [
    ...catalog.employees
      .filter((e) => !e.archived_at)
      .map((e) => ({ value: `employee:${e.id}`, label: e.name, group: t('field.employees'), icon: <ActorFace name={e.name} type="employee" id={e.id} /> })),
    ...catalog.squads.map((s) => ({ value: `squad:${s.id}`, label: s.name, group: t('field.squads'), icon: <ActorFace name={s.name} type="squad" id={s.id} /> })),
  ];
  const at = value.indexOf(':');
  const name = at > 0 ? catalog.actorName(value.slice(0, at), value.slice(at + 1)) : '';
  return (
    <OptionsPicker
      ariaLabel={t('field.owner')}
      options={options}
      selected={[value]}
      onSelect={onChange}
      trigger={
        <PropertyButton
          aria-label={t('field.owner')}
          icon={name ? <ActorAvatar name={name} type={value.slice(0, at)} id={value.slice(at + 1)} hoverCard /> : <CircleUser className="h-4 w-4 text-[var(--text-tertiary)]" />}
          label={name}
          placeholder={t('field.ownerNone')}
        />
      }
    />
  );
}

/** 任务属性栏「所属目标」：列出进行中的目标（已达成 / 已取消的不挂新任务），可清除。 */
export function GoalPicker({
  spaceId,
  value,
  onChange,
}: {
  spaceId: string;
  value: { id: string; title: string; status: GoalStatus } | null;
  onChange: (goalId: string | null) => void;
}) {
  const { t } = useTranslation('teamGoals');
  const { goals } = useGoals(spaceId);
  const icon = <Target className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />;
  const options: PickerOption[] = [
    { value: 'none', label: t('picker.none'), icon, empty: true },
    ...goals
      .filter((g) => g.status !== 'achieved' && g.status !== 'cancelled')
      .map((g) => ({ value: g.id, label: g.title, icon: <GoalStatusIcon status={g.status} /> })),
  ];
  return (
    <OptionsPicker
      ariaLabel={t('field.goal')}
      options={options}
      selected={[value?.id ?? 'none']}
      onSelect={(v) => onChange(v === 'none' ? null : v)}
      trigger={
        <PropertyButton
          aria-label={t('field.goal')}
          icon={value ? <GoalStatusIcon status={value.status} /> : icon}
          label={value?.title}
          placeholder={t('picker.none')}
        />
      }
    />
  );
}
