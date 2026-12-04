/**
 * 只读设置页顶部的提示卡（照 Multica SettingsReadOnlyNotice）：普通成员打开只有所有者 / 管理员能改的分区时，
 * 说明「你只能查看此页」，并列出可以找谁改。名单取本团队空间的所有者和管理员。
 */
import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function ReadOnlyNotice({ names }: { names: string[] }) {
  const { t } = useTranslation('team');
  return (
    <div role="note" aria-label={t('settings.readOnly.title')}
      className="mt-4 flex items-start gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--surface-chip)] px-4 py-3">
      <Lock size={16} strokeWidth={1.8} aria-hidden className="mt-0.5 shrink-0 text-[var(--text-secondary)]" />
      <div className="min-w-0 text-13">
        <p className="font-medium text-[var(--text-primary)]">{t('settings.readOnly.title')}</p>
        <p className="mt-0.5 text-[var(--text-secondary)]">
          {names.length > 0
            ? t('settings.readOnly.contact', { names: names.join(t('settings.readOnly.separator')) })
            : t('settings.readOnly.description')}
        </p>
      </div>
    </div>
  );
}
