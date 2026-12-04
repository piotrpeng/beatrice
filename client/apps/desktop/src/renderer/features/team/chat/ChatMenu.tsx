/**
 * 对话的「…」菜单，列表行和对话头部共用一份；列表行右键弹出的也是它（传 `ctx`）（照 Multica：置顶 / 重命名 / 归档 / 删除，删除确认后直接删，不用先归档）。
 * 菜单行照 Solo 会话菜单（共享 DropdownMenuItem + 侧栏 MENU_ITEM_CLASS，纯文字）。
 * 「重命名」等菜单关掉、焦点不再还给「…」之后才打开输入框，输入框拿到焦点并全选。
 */
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import type { ContextMenuState } from '../components/contextMenu';
import { chatApi, type TeamChat } from './model';

export function ChatActionsMenu({
  chat,
  trigger,
  ctx,
  onRename,
  onDeleted,
  onArchived,
  onDelete,
}: {
  chat: TeamChat;
  /** 「…」按钮；右键时不给，传 ctx */
  trigger?: ReactNode;
  ctx?: ContextMenuState;
  onRename: () => void;
  onDeleted: (chatId: string) => void;
  /** 归档成功后调用（页面据此把右边从被归档的对话上切走） */
  onArchived?: (chat: TeamChat) => void;
  /** 列表行用：删除改成行内确认；不给就弹窗确认（头部菜单没有「行」可替换） */
  onDelete?: () => void;
}) {
  const { t } = useTranslation('teamChat');
  const { confirm } = useConfirmDialog();
  const renameOnClose = useRef(false);
  const archived = chat.status === 'archived';

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };
  const remove = async () => {
    const ok = await confirm({
      title: t('delete.title'),
      description: t('delete.description', { title: chat.title || t('untitled') }),
      confirmText: t('delete.confirm'),
      confirmVariant: 'destructive',
    });
    if (ok)
      await run(async () => {
        await chatApi.remove(chat.id);
        onDeleted(chat.id);
      });
  };

  const items = (
    <>
      {!archived && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void run(() => chatApi.pin(chat.id, !chat.pinned))}>
          {chat.pinned ? t('menu.unpin') : t('menu.pin')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => (renameOnClose.current = true)}>
        {t('menu.rename')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        onSelect={() =>
          void run(async () => {
            await chatApi.archive(chat.id, !archived);
            if (!archived) onArchived?.(chat);
          })
        }
      >
        {archived ? t('menu.unarchive') : t('menu.archive')}
      </DropdownMenuItem>
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        variant="danger"
        onSelect={() => (onDelete ? onDelete() : void remove())}
      >
        {t('menu.delete')}
      </DropdownMenuItem>
    </>
  );
  const contentProps = {
    className: 'min-w-32',
    onClick: (e: MouseEvent) => e.stopPropagation(),
    onCloseAutoFocus: (e: Event) => {
      if (!renameOnClose.current) return;
      renameOnClose.current = false;
      e.preventDefault();
      onRename();
    },
  };
  if (ctx) return ctx.menu(items, contentProps);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" {...contentProps}>
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 改名输入框：一出来就聚焦并全选；回车 / 失焦保存，Esc 取消。文案与交互照 Solo 的 SessionRenameInput。 */
export function RenameInput({
  initial,
  className,
  onDone,
  onRegenerate,
}: {
  initial: string;
  className?: string;
  onDone: (title: string | null) => void;
  /** Magic 按钮：按对话内容重起标题；结果只填进输入框，Enter 确认才生效（照 Solo 的重命名框） */
  onRegenerate?: () => Promise<{ title: string | null; reason: string | null }>;
}) {
  const { t } = useTranslation('teamChat');
  const [value, setValue] = useState(initial);
  const [generating, setGenerating] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const next = value.trim();
    onDone(save && next && next !== initial ? next : null);
  };
  const regenerate = async () => {
    if (!onRegenerate || generating) return;
    setGenerating(true);
    try {
      const { title: next, reason } = await onRegenerate();
      if (done.current) return;
      if (next) {
        setValue(next);
        requestAnimationFrame(() => {
          ref.current?.focus();
          ref.current?.select();
        });
      } else if (reason === 'no_messages') {
        toast.warning(t('aiRename:noMaterial'));
      } else {
        toast.warning(t('common:ccAgent.rename.aiRenameFailed'));
      }
    } catch {
      if (!done.current) toast.warning(t('common:ccAgent.rename.aiRenameFailed'));
    } finally {
      setGenerating(false);
    }
  };
  return (
    <div className={cn('relative flex min-w-0 items-center', className)}>
      <input
        ref={ref}
        aria-label={t('menu.rename')}
        style={WINDOW_NO_DRAG_STYLE}
        className={cn('min-w-0 w-full rounded border border-[var(--border-default)] bg-transparent px-1 text-sm outline-none', onRegenerate && 'pr-6')}
        value={value}
        maxLength={256}
        onChange={(e) => setValue(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') finish(true);
          else if (e.key === 'Escape') finish(false);
        }}
      />
      {onRegenerate && (
        <button
          type="button"
          aria-label={t('common:ccAgent.rename.aiRename')}
          title={t('common:ccAgent.rename.aiRename')}
          aria-disabled={generating}
          style={WINDOW_NO_DRAG_STYLE}
          className="absolute right-0.5 flex h-5 w-5 items-center justify-center rounded text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] aria-disabled:opacity-60"
          // 按下不抢焦点：焦点离开输入框会先触发保存
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            void regenerate();
          }}
        >
          {generating ? <Spinner size={11} /> : <Sparkles size={12} />}
        </button>
      )}
    </div>
  );
}
