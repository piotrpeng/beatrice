import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { refreshKnownAwbProjects } from '@/hooks/useKnownAwbProjects';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (workingDir: string) => void;
}

/** 创建 Server 工作区，不启动引擎；引擎和模型留给新任务页选择。 */
export function AwbCreateProjectDialog({ open, onOpenChange, onCreated }: Props) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName('');
    setError('');
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const trimmed = name.trim();
  // 与 Server 的 VARCHAR(128) 和目录名 255 字节上限一致。
  const invalid = /[/\\\0]/.test(trimmed) || trimmed.includes('..') || trimmed === '.';
  const tooLong = [...trimmed].length > 128 || new TextEncoder().encode(trimmed).length > 255;
  // default 是平台保留工作区，不出现在个人项目列表里。
  const reserved = trimmed === 'default';
  const validation = invalid ? t('ccAgent.sidebar.blankProject.invalidName')
    : tooLong ? t('ccAgent.sidebar.blankProject.nameTooLong')
    : reserved ? t('ccAgent.sidebar.blankProject.reservedName') : '';

  const create = async () => {
    if (!trimmed || validation || busy.current) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      // 不用 ensure：重名必须报错，不能悄悄打开已有项目。
      await window.electronAPI.awb.rpc('workspace_create', { name: trimmed });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message.includes('workspace already exists')
        ? t('ccAgent.sidebar.blankProject.alreadyExists')
        : t('ccAgent.sidebar.blankProject.failed', { message }));
      busy.current = false;
      setPending(false);
      return;
    }
    // 创建已成功，刷新列表失败不能变成「创建失败」而诱使用户重复创建。
    void refreshKnownAwbProjects();
    busy.current = false;
    setPending(false);
    onOpenChange(false);
    onCreated(`awb://${trimmed}`);
  };

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => { if (!busy.current) onOpenChange(next); }}
      title={t('ccAgent.sidebar.blankProject.title')}
      description={t('ccAgent.sidebar.blankProject.description')}
      content={
        <div className="flex min-w-0 flex-col gap-2">
          <label className="flex min-w-0 flex-col gap-2 text-13 text-[var(--confirm-desc)]">
            <span>{t('ccAgent.sidebar.blankProject.name')}</span>
            <input
              ref={input}
              value={name}
              disabled={pending}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!(validation || error)}
              aria-describedby={validation || error ? 'blank-project-error' : undefined}
              onChange={(event) => { setName(event.target.value); setError(''); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void create();
                }
              }}
              className="w-full rounded-md border border-[var(--cmd-palette-border)] bg-[var(--input-bg,transparent)] px-2.5 py-1.5 text-13 text-[var(--confirm-title)] focus:outline-none focus:ring-1 focus:ring-[var(--ring)] disabled:opacity-60"
            />
          </label>
          {(validation || error) && (
            <p id="blank-project-error" role="alert" className="break-words text-12 text-destructive">
              {validation || error}
            </p>
          )}
        </div>
      }
      confirmText={t('ccAgent.sidebar.blankProject.create')}
      confirmDisabled={!trimmed || !!validation}
      loading={pending}
      onConfirm={() => { void create(); }}
    />
  );
}
