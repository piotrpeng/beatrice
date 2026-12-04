// Modified by the Kwork project.
import { useTranslation } from 'react-i18next';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import type { FilterStatus } from '../hooks/useSidebarFilter';
import { projectBulkArchiveActionForStatus } from '../lib/projectBulkArchiveAction';
import { MENU_ITEM_CLASS } from './menuStyles';

/** 「对话」是固定分类：只有组内搜索和整组归档 / 恢复，没有项目身份和共享目录那套操作。 */
export function DialogueGroupMenu({
  statusFilter,
  onSearch,
  onArchiveAll,
}: {
  statusFilter: FilterStatus;
  onSearch: () => void;
  onArchiveAll: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onSearch}>
        {t('ccAgent.sidebar.dialogueAction.search')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onArchiveAll}>
        <span>
          {t(
            projectBulkArchiveActionForStatus(statusFilter) === 'unarchive'
              ? 'ccAgent.sidebar.dialogueAction.restoreAll'
              : 'ccAgent.sidebar.projectAction.archivedAll',
          )}
        </span>
      </DropdownMenuItem>
    </>
  );
}
