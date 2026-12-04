/**
 * 表单里的选人框：点开是和任务负责人同款的弹出列表（头像、搜索、分组），
 * 触发框和 SelectField 一模一样，跟同一表单里的普通下拉并排不突兀。
 */
import { ChevronDown } from 'lucide-react';

import { selectTriggerClass } from '@/components/ui/select';
import { cn } from '@/lib/utils';

import { ActorFace } from '../avatar/ActorAvatar';
import { OptionsPicker, type PickerOption } from '../issues/pickers';

export function actorOption(
  type: 'member' | 'employee' | 'squad',
  id: string,
  name: string,
  value: string,
  extra?: Partial<PickerOption>,
): PickerOption {
  return { value, label: name, icon: <ActorFace name={name} type={type} id={id} />, ...extra };
}

export function ActorField({
  id,
  ariaLabel,
  options,
  value,
  onChange,
  placeholder,
  disabled,
  triggerClassName,
  searchPlaceholder,
  portalContainer,
}: {
  id?: string;
  ariaLabel: string;
  options: PickerOption[];
  value: string;
  onChange: (value: string) => void;
  /** value 不在选项里时显示的灰字 */
  placeholder?: string;
  disabled?: boolean;
  /** 换掉默认的 SelectField 外框，跟所在面板里的其它下拉一致（如工作流编辑器） */
  triggerClassName?: string;
  searchPlaceholder?: string;
  portalContainer?: HTMLElement | null;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <OptionsPicker
      portalContainer={portalContainer}
      searchPlaceholder={searchPlaceholder}
      ariaLabel={ariaLabel}
      options={options}
      selected={[value]}
      onSelect={onChange}
      width="w-[var(--radix-popover-trigger-width)]"
      trigger={
        <button
          type="button"
          id={id}
          disabled={disabled}
          aria-label={ariaLabel}
          data-value={value}
          data-placeholder={current ? undefined : ''}
          className={triggerClassName ?? cn(selectTriggerClass(), 'w-full')}
        >
          {current?.icon}
          <span className="min-w-0 flex-1 truncate text-left">{current?.label ?? placeholder}</span>
          <ChevronDown size={14} className="shrink-0 text-[var(--settings-eye-icon)]" aria-hidden="true" />
        </button>
      }
    />
  );
}

/** 多选版：框里排已选的人（头像 + 名字），点开同款列表勾选，选完不关 */
export function ActorMultiField({
  id,
  ariaLabel,
  options,
  values,
  onToggle,
  placeholder,
  disabled,
  portalContainer,
}: {
  id?: string;
  ariaLabel: string;
  options: PickerOption[];
  values: string[];
  onToggle: (value: string) => void;
  placeholder: string;
  disabled?: boolean;
  portalContainer?: HTMLElement | null;
}) {
  const picked = options.filter((o) => values.includes(o.value));
  return (
    <OptionsPicker
      portalContainer={portalContainer}
      multiple
      ariaLabel={ariaLabel}
      options={options}
      selected={values}
      onSelect={onToggle}
      width="w-[var(--radix-popover-trigger-width)]"
      trigger={
        <button
          type="button"
          id={id}
          aria-label={ariaLabel}
          disabled={disabled}
          data-placeholder={picked.length ? undefined : ''}
          className={cn(selectTriggerClass(), 'h-auto min-h-9 w-full py-1')}
        >
          {picked.length ? (
            <span className="flex min-w-0 flex-1 flex-wrap gap-1">
              {picked.map((o) => (
                <span key={o.value} className="inline-flex max-w-40 items-center gap-1 rounded-full bg-[var(--surface-chip)] py-0.5 pl-0.5 pr-2 text-12 text-[var(--text-primary)]">
                  {o.icon}
                  <span className="truncate">{o.label}</span>
                </span>
              ))}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate text-left">{placeholder}</span>
          )}
          <ChevronDown size={14} className="shrink-0 text-[var(--settings-eye-icon)]" aria-hidden="true" />
        </button>
      }
    />
  );
}
