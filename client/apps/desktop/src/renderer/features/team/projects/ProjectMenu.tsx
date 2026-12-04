/** 项目的「⋮」菜单（重命名项目 / 置顶项目 / 归档 / 删除项目）：项目列表每一行和项目详情页头用同一份，列表行右键弹出的也是它（传 `ctx`），说法照 Solo 侧栏项目菜单。 */
import { EllipsisVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useMenuExitSelection } from '@/components/ui/useMenuExitSelection';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import type { ContextMenuState } from '../components/contextMenu';

export function ProjectMenu({
  projectId,
  pinned,
  onRename,
  onTogglePin,
  onDelete,
  archived,
  onToggleArchive,
  deleting,
  className,
  ctx,
}: {
  projectId: string;
  pinned: boolean;
  onRename: () => void;
  onTogglePin: () => void;
  /** 没权限删除就不给 */
  onDelete?: () => void;
  archived?: boolean;
  onToggleArchive?: () => void;
  deleting?: boolean;
  className?: string;
  ctx?: ContextMenuState;
}) {
  const { t } = useTranslation('teamProjects');
  const renameMenu = useMenuExitSelection<'rename'>(projectId, onRename);
  const onCloseAutoFocus = (event: Event) => {
    // Other actions can open a confirmation while this menu is still fading out.
    event.preventDefault();
    renameMenu.onCloseAutoFocus(event);
  };
  const items = (
    <>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => renameMenu.queueSelection('rename')}>
        {t('action.rename')}
      </DropdownMenuItem>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onTogglePin}>
        {pinned ? t('action.unpin') : t('action.pin')}
      </DropdownMenuItem>
      {onToggleArchive && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={deleting} onSelect={onToggleArchive}>
          {t(archived ? 'action.restoreProject' : 'action.archiveProject')}
        </DropdownMenuItem>
      )}
      {onDelete && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={deleting} onSelect={onDelete}>
            {t(deleting ? 'action.deletingProject' : 'action.deleteProject')}
          </DropdownMenuItem>
        </>
      )}
    </>
  );
  if (ctx) return ctx.menu(items, { className: 'min-w-[160px]', onCloseAutoFocus });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TeamTip text={t('page.rowMenu')}>
          <button
            type="button"
            aria-label={t('page.rowMenu')}
            className={cn('flex size-7 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]', className)}
          >
            <EllipsisVertical size={14} strokeWidth={2} />
          </button>
        </TeamTip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[160px]" onCloseAutoFocus={onCloseAutoFocus}>
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
