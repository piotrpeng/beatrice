import { useTranslation } from 'react-i18next';
import { useAuth } from '@/contexts/AuthContext';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { useSoloTaskPreferences } from '@/hooks/useSoloTaskPreferences';
import { IDLE_ARCHIVE_DAYS } from '../../../shared/soloTaskPreferences';
import { SelectField } from '@/components/ui/select';
import { toast } from '@/lib/toast';

export function SoloTaskPreferencesSection() {
  const { t } = useTranslation();
  const { dataOwnerId } = useAuth();
  const projects = useProjectPickerOptions();
  const preferences = useSoloTaskPreferences(dataOwnerId);
  const projectValue = projects.some(({ path }) => path === preferences.defaultProject) ? preferences.defaultProject : '';
  const save = (setter: (value: string) => void) => (value: string) => {
    try {
      setter(value);
    } catch {
      toast.error(t('settings.soloTasks.saveFailed'));
    }
  };
  const card = 'flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] p-4';
  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-16 font-medium text-[var(--settings-section-title)]">{t('settings.soloTasks.title')}</h2>
      <div className={card}>
        <div className="min-w-0 flex-1">
          <p className="text-14 font-medium">{t('settings.soloTasks.defaultProject')}</p>
          <p className="mt-1 text-12 text-[var(--text-secondary)]">{t('settings.soloTasks.defaultProjectHint')}</p>
        </div>
        <SelectField
          ariaLabel={t('settings.soloTasks.defaultProject')}
          className="max-w-full"
          value={projectValue}
          onValueChange={save(preferences.setDefaultProject)}
          options={[
            { value: '', label: t('settings.soloTasks.lastProject') },
            ...projects.map((project) => ({
              value: project.path, label: project.name, description: project.description,
            })),
          ]}
        />
      </div>
      <div className={card}>
        <div className="min-w-0 flex-1">
          <p className="text-14 font-medium">{t('settings.soloTasks.idleArchive')}</p>
          <p className="mt-1 text-12 text-[var(--text-secondary)]">{t('settings.soloTasks.idleArchiveHint')}</p>
        </div>
        <SelectField
          ariaLabel={t('settings.soloTasks.idleArchive')}
          value={preferences.idleArchiveDays?.toString() ?? ''}
          onValueChange={save(preferences.setIdleArchiveDays)}
          options={[
            { value: '', label: t('settings.soloTasks.off') },
            ...IDLE_ARCHIVE_DAYS.map((days) => ({
              value: String(days), label: t('settings.soloTasks.idleDays', { count: days }),
            })),
          ]}
        />
      </div>
    </div>
  );
}
