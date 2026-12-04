// Modified by the Kwork project.
/**
 * DialogueStatusMenu — 对话区可见的状态筛选入口。
 *
 * 全局 Status 仍由 SidebarFilterPopover(「整理侧边栏」)持有;本组件复用同一份
 * filter.status / setStatus,把「活跃 / 已归档 / 全部」直接放在折叠 rail 的
 * 「对话」面板头上,免得只为切对话的归档视图去开主整理菜单。
 */

import { Check, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { FilterStatus } from '../../hooks/useSidebarFilter';
import { MENU_ITEM_CLASS } from '../menuStyles';

export const DIALOGUE_STATUS_OPTIONS: ReadonlyArray<{
  value: FilterStatus;
  labelKey: string;
}> = [
  { value: 'active', labelKey: 'ccAgent.sidebar.filterStatus.active' },
  { value: 'archived', labelKey: 'ccAgent.sidebar.filterStatus.archived' },
  { value: 'all', labelKey: 'ccAgent.sidebar.filterStatus.all' },
];

export function DialogueStatusMenu({
  status,
  onStatusChange,
  buttonClassName,
  iconSize = 14,
}: {
  status: FilterStatus;
  onStatusChange: (status: FilterStatus) => void;
  buttonClassName?: string;
  iconSize?: number;
}) {
  const { t } = useTranslation();
  const statusLabel = t(
    DIALOGUE_STATUS_OPTIONS.find((option) => option.value === status)?.labelKey ??
      'ccAgent.sidebar.filterStatus.active',
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Tip text={`${t('ccAgent.sidebar.filterStatusHeading')}: ${statusLabel}`} side="bottom">
          <button
            type="button"
            aria-label={`${t('ccAgent.sidebar.filterStatusHeading')}: ${statusLabel}`}
            className={cn(
              'flex shrink-0 items-center justify-center rounded-full',
              'text-[var(--sidebar-list-muted)]',
              'transition-colors hover:text-[var(--sidebar-nav-text)]',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              buttonClassName,
            )}
          >
            <SlidersHorizontal size={iconSize} strokeWidth={2} />
          </button>
        </Tip>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="bottom"
        align="end"
        sideOffset={8}
        className="w-[180px]"
      >
        <div className="px-2 py-1.5 text-xs font-medium text-[var(--cmd-palette-item-meta)]">
          {t('ccAgent.sidebar.filterStatusHeading')}
        </div>
        {DIALOGUE_STATUS_OPTIONS.map((option) => (
          <DropdownMenuItem
            key={option.value}
            onSelect={() => onStatusChange(option.value)}
            className={MENU_ITEM_CLASS}
          >
            <span className="truncate">{t(option.labelKey)}</span>
            {status === option.value && (
              <Check size={15} className="ml-auto shrink-0 text-[var(--msg-assistant-text)]" />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
