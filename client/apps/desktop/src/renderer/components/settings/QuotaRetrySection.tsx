import { useState } from 'react';

import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { decodeTeamError } from '@/features/team/api';
import { saveTeamMe, useTeamMe, type TeamMe } from '@/features/team/useTeamMe';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_HINT_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from './settingsRowClasses';

export function QuotaRetrySection({ mode }: { mode: 'solo' | 'team' }) {
  const me = useTeamMe();
  const [saving, setSaving] = useState(false);
  if (!me) return null;
  const key: 'solo_quota_auto_resume' | 'team_quota_auto_retry' =
    mode === 'solo' ? 'solo_quota_auto_resume' : 'team_quota_auto_retry';
  const label = mode === 'solo' ? '额度恢复后自动继续' : '额度恢复后自动重试';
  const hint =
    mode === 'solo'
      ? '额度耗尽导致会话暂停时，额度恢复后自动继续当前会话。'
      : '数字员工因额度耗尽失败时，额度恢复后自动重新运行。';
  const save = async (value: boolean) => {
    setSaving(true);
    try {
      await saveTeamMe({ [key]: value } as Pick<TeamMe, typeof key>);
    } catch (error) {
      toast.error(decodeTeamError(error).message || '保存设置失败');
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="pb-[18px]" aria-label={label}>
      <div className={SETTINGS_CARD_CLASS}>
        <div className={SETTINGS_ROW_CLASS}>
          <div className="min-w-0 flex-1">
            <div className={SETTINGS_ROW_LABEL_CLASS}>{label}</div>
            <p className={SETTINGS_ROW_HINT_CLASS}>{hint}</p>
          </div>
          <Switch
            checked={me[key] !== false}
            disabled={saving}
            aria-label={label}
            onCheckedChange={(value) => void save(value)}
          />
        </div>
      </div>
    </section>
  );
}
