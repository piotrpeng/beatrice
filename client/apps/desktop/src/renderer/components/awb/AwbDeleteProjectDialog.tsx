/**
 * AwbDeleteProjectDialog —— 删除 AWB 项目的确认弹窗。
 *
 * 删除会连服务器上的文件一起消失，不可恢复，所以主按钮要等用户把项目名原样
 * 输入一遍才解锁（对齐删仓库那类不可逆操作的心智）。删除期间弹窗锁住不关。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { cn } from '@/lib/utils';

interface Props {
  open: boolean;
  /** 待删除的工作区名；关闭态可为 null。 */
  workspaceName: string | null;
  onOpenChange: (open: boolean) => void;
  /** 用户确认后的实际删除动作。抛错时弹窗保持打开，由调用方提示失败原因。 */
  onConfirm: (workspaceName: string) => Promise<void>;
}

export function AwbDeleteProjectDialog({ open, workspaceName, onOpenChange, onConfirm }: Props) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setTyped('');
    setPending(false);
    // Radix 开场把焦点给 Cancel，下一帧再抢回输入框，省一次点击。
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open, workspaceName]);

  const matched = workspaceName !== null && typed.trim() === workspaceName;

  const handleConfirm = useCallback(() => {
    if (!workspaceName || !matched || pending) return;
    setPending(true);
    void (async () => {
      try {
        await onConfirm(workspaceName);
        setPending(false);
        onOpenChange(false);
      } catch {
        // 失败提示由调用方 toast；这里只解锁弹窗让用户重试或取消。
        setPending(false);
      }
    })();
  }, [matched, onConfirm, onOpenChange, pending, workspaceName]);

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        // 删除进行中不许关（Radix 的 Action 会主动请求关闭）。
        if (pending && !next) return;
        onOpenChange(next);
      }}
      title={t('ccAgent.sidebar.projectAction.deleteAwbConfirmTitle', {
        name: workspaceName ?? '',
      })}
      description={t('ccAgent.sidebar.projectAction.deleteAwbConfirmDescription')}
      content={
        <label className="flex flex-col gap-2 text-13 text-[var(--confirm-desc)]">
          <span>
            {t('ccAgent.sidebar.projectAction.deleteAwbConfirmPrompt', {
              name: workspaceName ?? '',
            })}
          </span>
          <input
            ref={inputRef}
            value={typed}
            spellCheck={false}
            autoComplete="off"
            disabled={pending}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleConfirm();
              }
            }}
            className={cn(
              'w-full rounded-md px-2.5 py-1.5 text-13',
              'bg-[var(--input-bg,transparent)] text-[var(--confirm-title)]',
              'border border-[var(--cmd-palette-border)]',
              'focus:outline-none focus:ring-1 focus:ring-[hsl(var(--destructive))]',
              'disabled:opacity-60',
            )}
          />
        </label>
      }
      confirmText={t('ccAgent.sidebar.projectAction.deleteAwbConfirmAction')}
      confirmVariant="destructive"
      confirmDisabled={!matched}
      loading={pending}
      onConfirm={handleConfirm}
    />
  );
}
