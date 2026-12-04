import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { refresh } from '../hooks/useSkillhub';

/** AWB 个人目录里从 URL 导入的技能：重新拉来源链接覆盖安装。开关状态按名字记，覆盖后保持原样。 */
export function SkillRefreshFromSource({ skill }: { skill: SkillhubSkill }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  if (skill.kind !== 'skill' || !skill.sourceUrl) return null;
  const run = async () => {
    setBusy(true);
    try {
      const res = await window.electronAPI.awb.addPackage({
        kind: 'skill',
        source: 'url',
        url: skill.sourceUrl,
        name: skill.name,
        overwrite: true,
      });
      await refresh();
      toast.success(t('awbPlugin.refreshed', { name: res.name || skill.name }));
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
          : t('awbPlugin.refreshFailed'),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Tip text={skill.sourceUrl}>
      <button
        type="button"
        onClick={() => { void run(); }}
        disabled={busy}
        className={cn(
          'flex h-9 shrink-0 items-center gap-2 rounded-full border px-[18px]',
          'text-sm font-medium',
          'border-[var(--confirm-btn-secondary-border)] bg-transparent text-[var(--settings-btn-secondary-text)]',
          'hover:bg-[var(--surface-hover)]',
          'disabled:opacity-50 disabled:cursor-not-allowed',
          'transition-colors',
        )}
      >
        <RefreshCw size={14} className={cn('shrink-0', busy && 'animate-spin')} />
        <span>{t('skillhub.refreshFromSource')}</span>
      </button>
    </Tip>
  );
}
