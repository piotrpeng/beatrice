/**
 * 应用设置「通用」里资料卡下面的「个人资料」小节（照 Multica account-tab「关于你」+ preferences-tab「时区」）：按人存在 Server，所有团队空间共用。
 * 名字和头像在上面的资料卡里改，这里只有：
 * - 「关于你」：你是所有者的数字员工每次运行时带给它（最多 2000 字），失焦自动保存；
 * - 时区：Team 里的唤醒时间、用量按天统计，以及新建自动化 / 唤醒的默认时区；「跟随系统」就用这台电脑的时区。
 * 取不到 Team 的个人资料（没开 Team、Server 不通）时整节不显示。
 */
import { Globe } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_DIVIDER_CLASS,
  SETTINGS_ROW_HINT_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
  SETTINGS_SECTION_TITLE_CLASS,
} from '@/components/settings/settingsRowClasses';
import { Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../../api';
import { timezoneCity, timezoneOffset } from '../../autopilots/autopilotData';
import { FieldButton, useTimezoneOptions } from '../../autopilots/ScheduleEditor';
import { OptionsPicker } from '../../issues/pickers';
import { systemTimezone } from '../../timezone';
import { saveTeamMe, useTeamMe, type TeamMe } from '../../useTeamMe';
import { SettingsSaveState, useSaveStatus } from './SettingsLayout';

/** 照 Multica MaxProfileDescriptionLen */
const MAX_DESCRIPTION = 2000;

export function TeamProfileFields() {
  const { t } = useTranslation();
  const { t: ta } = useTranslation('teamAutopilots');
  const me = useTeamMe();
  const [desc, setDesc] = useState<string | null>(null);
  // 拿到资料后填一次；之后以本地编辑为准，保存成功由 useTeamMe 带回同样的值
  useEffect(() => {
    if (me && desc === null) setDesc(me.profile_description ?? '');
  }, [me, desc]);
  const tz = me?.timezone ?? '';
  const system = systemTimezone();
  const zones = useTimezoneOptions(tz || system);
  const saving = useSaveStatus();
  if (!me || desc === null) return null;

  const tooLong = desc.length > MAX_DESCRIPTION;
  const save = async (patch: Pick<TeamMe, 'profile_description' | 'timezone'>) => {
    try {
      await saving.run(() => saveTeamMe(patch));
    } catch (error) {
      toast.error(decodeTeamError(error).message || t('settings.teamProfile.failed'));
    }
  };
  const saveDesc = () => {
    if (!tooLong && desc.trim() !== (me.profile_description ?? '')) void save({ profile_description: desc });
  };
  const systemLabel = t('settings.teamProfile.timezoneSystem', { city: timezoneCity(ta, system) });

  return (
    <div className="flex flex-col gap-[14px]">
      <div className="flex min-w-0 items-end justify-between gap-4">
        <h2 className={SETTINGS_SECTION_TITLE_CLASS}>{t('settings.teamProfile.section')}</h2>
        <SettingsSaveState status={saving.status} />
      </div>
      <div className={SETTINGS_CARD_CLASS}>
        <div className="grid items-start gap-2 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
          <div className="min-w-0 sm:pt-2">
            <label htmlFor="team-profile-about" className={SETTINGS_ROW_LABEL_CLASS}>{t('settings.teamProfile.about')}</label>
            <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{t('settings.teamProfile.aboutHint')}</p>
          </div>
          <div className="min-w-0">
            <Textarea id="team-profile-about" rows={5} value={desc} placeholder={t('settings.teamProfile.aboutPlaceholder')}
              error={tooLong} aria-invalid={tooLong} onChange={setDesc} onBlur={saveDesc} />
            <div className={cn('mt-1 text-right text-12', tooLong ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]')} aria-live="polite">
              {desc.length}/{MAX_DESCRIPTION}
            </div>
            {tooLong && (
              <p className="mt-1 text-12 text-[var(--error-fg)]">{t('settings.teamProfile.tooLong', { max: MAX_DESCRIPTION, count: desc.length })}</p>
            )}
          </div>
        </div>
        <div className={SETTINGS_ROW_DIVIDER_CLASS} />
        <div className="grid items-start gap-2 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
          <div className="min-w-0 sm:pt-2">
            <div className={SETTINGS_ROW_LABEL_CLASS}>{t('settings.teamProfile.timezone')}</div>
          </div>
          <div className="min-w-0">
            <OptionsPicker ariaLabel={t('settings.teamProfile.timezone')} width="w-80" align="end" selected={[tz]}
              options={[{ value: '', label: systemLabel, trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{timezoneOffset(system)}</span> }, ...zones]}
              onSelect={(next) => next !== tz && void save({ timezone: next })}
              trigger={<FieldButton icon={<Globe size={14} />} label={tz ? timezoneCity(ta, tz) : systemLabel}
                trailing={timezoneOffset(tz || system)} />} />
          </div>
        </div>
      </div>
    </div>
  );
}
