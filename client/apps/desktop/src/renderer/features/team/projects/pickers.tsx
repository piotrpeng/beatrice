/**
 * 项目属性的选择器（和任务属性同一套「按钮 + 弹出列表」）：状态（带状态圈）、优先级、负责人、图标；项目图标本身（ProjectIcon）。
 */
import { CircleUser } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { DeferredPopup } from '../components/DeferredPopup';
import { PriorityIcon, StatusIcon } from '../issues/icons';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { customIcon, ProjectIcon } from './ProjectIcon';
import { OptionsPicker, type PickerOption, PropertyButton } from '../issues/pickers';
import type { StatusCategory } from '../issues/types';
import { type Actor, PROJECT_PRIORITIES, PROJECT_STATUSES, type ProjectPriority, type ProjectStatus } from './model';

/** 项目状态图标：借任务的状态圈（计划中 = 空圈，进行中 = 半圈，已暂停 = 灰半圈，已完成 = 勾，已取消 = 叉）。 */
const PROJECT_STATUS_LOOK: Record<ProjectStatus, { category: StatusCategory; color: string }> = {
  planned: { category: 'unstarted', color: '#6b7280' },
  in_progress: { category: 'started', color: '#f59e0b' },
  paused: { category: 'started', color: '#6b7280' },
  completed: { category: 'done', color: '#3b82f6' },
  cancelled: { category: 'closed', color: '#6b7280' },
};

/** 状态徽标的底色：该状态的颜色压到 15% 铺在中性底上，深浅色都认得出（照 Multica ProjectStatusBadge） */
export function projectStatusTint(status: ProjectStatus): string {
  const look = PROJECT_STATUS_LOOK[status] ?? PROJECT_STATUS_LOOK.planned;
  return `color-mix(in srgb, ${look.color} 15%, transparent)`;
}

export function ProjectStatusIcon({ status }: { status: ProjectStatus }) {
  const look = PROJECT_STATUS_LOOK[status] ?? PROJECT_STATUS_LOOK.planned;
  return <StatusIcon category={look.category} color={look.color} />;
}

export function ProjectStatusPicker({ value, onChange, trigger }: { value: ProjectStatus; onChange: (v: ProjectStatus) => void; trigger?: ReactNode }) {
  const { t } = useTranslation('teamProjects');
  const node = trigger ?? <PropertyButton aria-label={t('field.status')} icon={<ProjectStatusIcon status={value} />} label={t(`status.${value}`)} />;
  return (
    <DeferredPopup trigger={node} ariaLabel={t('field.status')}>
      {(open) => (
        <OptionsPicker
          defaultOpen={open}
          ariaLabel={t('field.status')}
          searchable={false}
          options={PROJECT_STATUSES.map((s) => ({ value: s, label: t(`status.${s}`), icon: <ProjectStatusIcon status={s} /> }))}
          selected={[value]}
          onSelect={(v) => onChange(v as ProjectStatus)}
          trigger={node}
        />
      )}
    </DeferredPopup>
  );
}

export function ProjectPriorityPicker({ value, onChange, trigger }: { value: ProjectPriority; onChange: (v: ProjectPriority) => void; trigger?: ReactNode }) {
  const { t } = useTranslation('teamProjects');
  const node = trigger ?? <PropertyButton aria-label={t('field.priority')} icon={<PriorityIcon priority={value} />} label={t(`priority.${value}`)} />;
  return (
    <DeferredPopup trigger={node} ariaLabel={t('field.priority')}>
      {(open) => (
        <OptionsPicker
          defaultOpen={open}
          ariaLabel={t('field.priority')}
          searchable={false}
          options={PROJECT_PRIORITIES.map((p) => ({ value: p, label: t(`priority.${p}`), icon: <PriorityIcon priority={p} /> }))}
          selected={[value]}
          onSelect={(v) => onChange(v as ProjectPriority)}
          trigger={node}
        />
      )}
    </DeferredPopup>
  );
}

/** 负责人：成员或数字员工（小队不能当项目负责人）；值是 `member:<id>` / `employee:<id>`，空串 = 无。 */
export function LeadPicker({ actors, value, onChange, trigger, defaultOpen }: {
  actors: Actor[]; value: string; onChange: (key: string) => void; trigger?: ReactNode; defaultOpen?: boolean;
}) {
  const { t } = useTranslation('teamProjects');
  const current = actors.find((a) => `${a.type}:${a.id}` === value);
  const node = trigger ?? (
    <PropertyButton
      aria-label={t('field.lead')}
      icon={current ? <ActorAvatar name={current.name} type={current.type} id={current.id} hoverCard /> : <CircleUser className="h-4 w-4 text-[var(--text-tertiary)]" />}
      label={current?.name}
      placeholder={t('lead.none')}
    />
  );
  return (
    <DeferredPopup trigger={node} ariaLabel={t('field.lead')} eager={defaultOpen}>
      {(open) => {
        const options: PickerOption[] = [
          { value: '', label: t('lead.none'), icon: <CircleUser className="h-4 w-4 text-[var(--text-tertiary)]" /> },
          ...(['member', 'employee'] as const).flatMap((type) =>
            actors
              .filter((a) => a.type === type)
              .map((a) => ({
                value: `${type}:${a.id}`,
                label: a.name,
                group: t(type === 'member' ? 'lead.members' : 'lead.employees'),
                icon: <ActorFace name={a.name} type={type} id={a.id} />,
              })),
          ),
        ];
        return <OptionsPicker defaultOpen={defaultOpen || open} ariaLabel={t('field.lead')} options={options} selected={[value]} onSelect={onChange} trigger={node} />;
      }}
    </DeferredPopup>
  );
}

const PROJECT_ICONS = ['', '🚀', '🎯', '🧩', '🛠️', '🧪', '📦', '📝', '📊', '🔧', '💡', '🔬', '🖥️', '📱', '🌐', '🔒', '⚙️', '🎨', '📚', '🧠', '⚡', '🐞', '✅', '⭐'];

/** 没选过图标（含早先默认写进去的 📁）就和 Solo 侧栏项目同款单色线框文件夹；选了 emoji 才显示 emoji。 */
export { ProjectIcon };

/** 项目图标：图标按钮，点开选一个（照 Multica 的 emoji 选择；第一格是默认的线框文件夹）。 */
export function ProjectIconPicker({ value, onChange, size = 'md' }: { value: string; onChange: (icon: string) => void; size?: 'md' | 'lg' }) {
  const { t } = useTranslation('teamProjects');
  const [open, setOpen] = useState(false);
  const current = customIcon(value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <TeamTip text={t('field.icon')}>
          <button
            type="button"
            aria-label={t('field.icon')}
            className={cn(
              'flex shrink-0 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]',
              size === 'lg' ? 'h-9 w-9 text-2xl' : 'h-8 w-8 text-lg',
            )}
          >
            <ProjectIcon value={value} size={size === 'lg' ? 22 : 18} />
          </button>
        </TeamTip>
      </PopoverTrigger>
      <PopoverContent align="start" className="z-[10001] w-auto p-1.5">
        <div role="listbox" aria-label={t('field.icon')} className="grid grid-cols-8 gap-0.5">
          {PROJECT_ICONS.map((icon) => (
            <button
              key={icon || 'default'}
              type="button"
              role="option"
              aria-selected={icon === current}
              className={cn(
                'flex h-8 w-8 items-center justify-center rounded-md text-lg hover:bg-[var(--surface-hover)]',
                icon === current && 'bg-[var(--surface-chip)]',
              )}
              onClick={() => {
                onChange(icon);
                setOpen(false);
              }}
            >
              <ProjectIcon value={icon} size={18} />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
