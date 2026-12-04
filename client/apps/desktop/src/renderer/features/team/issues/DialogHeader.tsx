/**
 * Team 弹窗的标题区（版式照 Solo「创建自动化」）：22px 标题 + 一句说明 + 右上角 ×；`extra` 放在 × 左边（如展开按钮）。
 * 放在 Radix Dialog.Content 里用。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** 标题区里的圆形图标按钮 */
export const DIALOG_ICON_BUTTON =
  'flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--cmd-palette-item-meta)] hover:bg-[var(--confirm-btn-secondary-hover)]';

export function DialogHeader({ title, subtitle, extra }: { title: ReactNode; subtitle?: ReactNode; extra?: ReactNode }) {
  const { t } = useTranslation('teamIssues');
  return (
    <header className="flex shrink-0 items-start gap-2 pb-2 pl-6 pr-4 pt-5">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <Dialog.Title className="text-[22px] font-normal leading-tight text-[var(--msg-assistant-text)]">{title}</Dialog.Title>
        {subtitle && <p className="text-sm text-[var(--cmd-palette-item-meta)]">{subtitle}</p>}
      </div>
      {extra}
      <Dialog.Close asChild>
        <button type="button" aria-label={t('action.close')} className={DIALOG_ICON_BUTTON}>
          <X size={16} />
        </button>
      </Dialog.Close>
    </header>
  );
}
