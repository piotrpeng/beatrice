/**
 * 全局下拉：Radix Select（胶囊触发器、圆角浮层、勾选标记），不用原生 <select>（原生弹层由系统绘制，样式管不到）。
 * 浮层宽取 max(触发器宽, 240px)、最多 360px；选项和触发器里的已选项都单行截断，悬停看全称。
 * Radix 的 ItemText 会吞掉 className，截断要套在外层 span 上。
 * Radix 不允许选项值为空串：空串选项内部换成 EMPTY 占位值，对外仍是 ''；没有空串选项且 value 为 '' 时显示 placeholder。
 */
// Modified by the Kwork project.
import * as Select from '@radix-ui/react-select';
import { Check, ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

const EMPTY = '__empty__';

/** 胶囊触发器的样式；别处自绘弹层、但要和 SelectField 并排看起来一样时（如选人框）也用它 */
export const selectTriggerClass = (size: 'sm' | 'md' = 'md') =>
  cn(
    'flex max-w-full shrink-0 items-center justify-between gap-2 rounded-full border px-3 text-13 outline-none transition-colors',
    size === 'sm' ? 'h-7' : 'h-9',
    'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
    'data-[placeholder]:text-[var(--text-tertiary)] enabled:hover:bg-[var(--settings-menu-bg-hover)] focus:ring-2 focus:ring-[var(--focus-ring-soft)] disabled:opacity-60',
  );

export function SelectField<V extends string>({
  id,
  value,
  onValueChange,
  options,
  ariaLabel,
  disabled,
  className,
  size = 'md',
  placeholder,
}: {
  id?: string;
  value: V;
  onValueChange: (value: V) => void;
  /** 给了 group 的按出现顺序分组，组名做小标题（替原生 optgroup） */
  options: { value: V; label: string; group?: string; icon?: ReactNode; description?: string; disabled?: boolean }[];
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
  /** sm 跟 28px 高的分段控件并排用 */
  size?: 'sm' | 'md';
  /** value 不在选项里（含 ''）时触发器显示的灰字 */
  placeholder?: string;
}) {
  const item = (o: { value: V; label: string; icon?: ReactNode; description?: string; disabled?: boolean }) => (
    <Select.Item
      key={o.value}
      value={o.value === '' ? EMPTY : o.value}
      disabled={o.disabled}
      title={o.label}
      data-value={o.value}
      className={cn(
        'flex min-h-9 w-full cursor-pointer select-none items-center justify-between gap-3 rounded-[8px] px-3 text-left text-13 outline-none transition-colors',
        'text-[var(--settings-input-text)] data-[highlighted]:bg-[var(--settings-menu-bg-hover)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
        'data-[state=checked]:bg-[var(--settings-menu-bg-selected)] data-[state=checked]:text-[var(--settings-menu-text-selected)]',
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col py-1">
        {/* 图标和名称在 ItemText 里，触发器里的已选项也带图标；说明在外面，只出现在浮层 */}
        <Select.ItemText>
          <span className="inline-flex max-w-full items-center gap-2 align-middle">
            {o.icon}
            <span className="truncate">{o.label}</span>
          </span>
        </Select.ItemText>
        {o.description && <span className="truncate text-12 text-[var(--text-tertiary)]">{o.description}</span>}
      </span>
      <Select.ItemIndicator className="shrink-0">
        <Check size={16} className="shrink-0 text-[var(--settings-theme-icon-active)]" />
      </Select.ItemIndicator>
    </Select.Item>
  );
  return (
    <Select.Root
      value={value === '' && !options.some((o) => o.value === '') ? '' : value === '' ? EMPTY : value}
      onValueChange={(v) => onValueChange((v === EMPTY ? '' : v) as V)}
      disabled={disabled}
    >
      <Select.Trigger
        id={id}
        aria-label={ariaLabel}
        data-value={value}
        className={cn(selectTriggerClass(size), className)}
      >
        <span className="min-w-0 flex-1 truncate text-left">
          <Select.Value placeholder={placeholder} />
        </span>
        <Select.Icon asChild>
          <ChevronDown size={14} className="shrink-0 text-[var(--settings-eye-icon)]" aria-hidden="true" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          position="popper"
          side="bottom"
          align="end"
          sideOffset={6}
          className={cn(
            'z-[10010] max-h-[18rem] w-[max(var(--radix-select-trigger-width),240px)] max-w-[360px] overflow-y-auto rounded-xl p-2',
            'border border-[var(--settings-input-border)] bg-[var(--settings-theme-card-bg)] shadow-[var(--shadow-menu)]',
            // 轻浮层进出场，和下拉菜单同一套（DESIGN §14.4 Light overlay）
            'origin-[var(--radix-select-content-transform-origin)] data-[state=open]:animate-float-in data-[state=closed]:animate-float-out',
          )}
        >
          <Select.Viewport className="flex flex-col gap-[2px]">
            {groupsOf(options).map(([group, items]) =>
              group ? (
                <Select.Group key={group}>
                  <Select.Label className="px-3 pb-1 pt-2 text-12 text-[var(--text-tertiary)]">{group}</Select.Label>
                  {items.map(item)}
                </Select.Group>
              ) : (
                items.map(item)
              ),
            )}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

/** 相邻同组的选项归在一起；没有 group 的单独成段、不出小标题。 */
function groupsOf<T extends { group?: string }>(options: T[]): [string | undefined, T[]][] {
  const out: [string | undefined, T[]][] = [];
  for (const o of options) {
    const last = out[out.length - 1];
    if (last && last[0] === o.group) last[1].push(o);
    else out.push([o.group, [o]]);
  }
  return out;
}
