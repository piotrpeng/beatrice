/**
 * 小队详情左栏的「指引」：平时按 Markdown 正文显示（保留单个换行），窄窗口超过约 4 行、宽窗口超过约 10 行就折起来，
 * 底下「展开全部 / 收起」。能管理的人标题右边有「编辑」，点了弹出宽编辑窗口（和任务描述同一个所见即所得编辑器），
 * 「保存」成功才关；改了没保存就关窗先问一句。没写过指引时：能管理的人看到一行说明 + 「写指引」，其他人看到「暂无指引」。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Pencil } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { cn } from '@/lib/utils';

import { InstructionsEditor } from '../components/InstructionsEditor';
import { keepLineBreaks } from '../employees/EmployeeTabs';
import { DialogHeader } from '../issues/DialogHeader';

export function SquadInstructions({ squadId, value, canManage, onSave }: {
  squadId: string;
  value: string;
  canManage: boolean;
  /** 存成功返回 true */
  onSave: (instructions: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamSquads');
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const body = useRef<HTMLDivElement>(null);

  // 折起来时内容有没有被截掉，决定要不要出「展开全部」
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || expanded) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [value, expanded]);

  return (
    <section aria-label={t('instructions.title')} className="px-5 py-4">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="min-w-0 flex-1 text-13 font-medium text-[var(--text-primary)]">{t('instructions.title')}</h2>
        {canManage && value && (
          <Button size="xs" variant="secondary" tone="quiet" compact onClick={() => setEditing(true)}>
            <Pencil size={12} />
            {t('instructions.edit')}
          </Button>
        )}
      </div>
      {value ? (
        <>
          <div ref={body} data-testid="squad-instructions-body"
            className={cn('overflow-hidden text-13 leading-[1.6] text-[var(--text-primary)]',
              !expanded && 'max-h-[6.5rem] lg:max-h-[16.5rem]')}>
            <MarkdownRenderer content={keepLineBreaks(value)} workingDir="" allowPrivilegedLinks={false} />
          </div>
          {(clipped || expanded) && (
            <button type="button" onClick={() => setExpanded((v) => !v)}
              className="mt-1.5 text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline">
              {expanded ? t('instructions.collapse') : t('instructions.expand')}
            </button>
          )}
        </>
      ) : canManage ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-12 text-[var(--text-secondary)]">{t('instructions.hint')}</p>
          <Button size="xs" variant="secondary" compact onClick={() => setEditing(true)}>
            <Pencil size={12} />
            {t('instructions.write')}
          </Button>
        </div>
      ) : (
        <p className="text-12 text-[var(--text-tertiary)]">{t('instructions.none')}</p>
      )}
      {editing && (
        <InstructionsDialog squadId={squadId} value={value} onSave={onSave} onClose={() => setEditing(false)} />
      )}
    </section>
  );
}

function InstructionsDialog({ squadId, value, onSave, onClose }: {
  squadId: string;
  value: string;
  onSave: (instructions: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useTranslation('teamSquads');
  const { confirm } = useConfirmDialog();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dirty = draft !== null && draft !== value;

  const close = async () => {
    if (dirty && !(await confirm({
      title: t('discard.title'), description: t('discard.description'), confirmText: t('discard.confirm'),
      cancelText: t('discard.keep'), confirmVariant: 'destructive',
    }))) return;
    onClose();
  };
  const save = async () => {
    if (draft === null || draft === value) return;
    setBusy(true);
    const ok = await onSave(draft);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Dialog.Root open onOpenChange={(v) => !v && void close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[calc(100vh-64px)] w-[720px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('instructions.dialogTitle')} />
          <div className="flex min-h-0 flex-col gap-3 px-6 pb-5 pt-2">
            <InstructionsEditor value={draft ?? value} resetKey={squadId} label={t('instructions.title')}
              placeholder={t('instructions.placeholder')} className="min-h-[320px] max-h-[60vh]" onChange={setDraft} />
            <div className="flex items-center justify-end gap-3">
              {dirty && <span className="text-12 text-[var(--text-secondary)]">{t('instructions.unsaved')}</span>}
              <Button variant="secondary" size="md" onClick={() => void close()}>{t('common.cancel')}</Button>
              <Button variant="cta" size="md" disabled={!dirty || busy} loading={busy} onClick={() => void save()}>
                {t('common.save')}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
