/**
 * 从右侧滑出的模板详情（设置·团队模板里点开一个模板）：内容是共用的 `TemplateDetail`，底部放调用方给的按钮。
 * 进出场和任务预览同一种侧滑（.team-slide-right，DESIGN §14.4）；关的时候留着最后一个模板播完滑出。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';

import type { TeamTemplate } from './model';
import { TemplateDetail } from './TemplateDetail';

export function TemplateDrawer({
  template,
  onClose,
  hint,
  actions,
}: {
  template: TeamTemplate | null;
  onClose: () => void;
  /** 底栏左侧的一句说明 */
  hint?: ReactNode;
  actions?: ReactNode;
}) {
  const { t } = useTranslation('teamTemplates');
  const last = useRef(template);
  if (template) last.current = template;
  const shown = template ?? last.current;
  return (
    <Dialog.Root open={!!template} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[9000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="team-slide-right fixed inset-y-0 right-0 z-[9000] flex w-[min(600px,92vw)] flex-col border-l border-[var(--settings-theme-card-border)] bg-content-area shadow-menu"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          {shown && (
            <>
              <Dialog.Title className="sr-only">{shown.name}</Dialog.Title>
              <div className="flex justify-end px-3 pt-3">
                <Dialog.Close
                  className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  aria-label={t('detail.close')}
                >
                  <X size={16} />
                </Dialog.Close>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-7 pb-7">
                <TemplateDetail template={shown} narrow />
              </div>
              {(hint || actions) && (
                <div className="flex items-center gap-2.5 border-t border-[var(--settings-theme-card-border)] px-7 py-3">
                  <span className="min-w-0 flex-1 text-12 text-[var(--text-tertiary)]">{hint}</span>
                  {actions}
                </div>
              )}
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
