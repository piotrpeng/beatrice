/** 模板库里的一张卡片：名称、描述、发布人、来源团队空间、包含多少东西、装过几次；右侧放调用方给的按钮。 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { INSTALL_KINDS, type TeamTemplate } from './model';

/** summary 里的计数：键可能是 `employees` 也可能是 `employee` */
export function templateCounts(tpl: TeamTemplate) {
  const s = tpl.summary ?? {};
  const kinds = INSTALL_KINDS.filter((k) => k !== 'workflow' || !('projects' in s || 'goals' in s));
  return kinds.map((kind) => ({ kind, n: Number(s[`${kind}s`] ?? s[kind] ?? 0) || 0 })).filter((c) => c.n > 0);
}

export function TemplateCard({ template, actions }: { template: TeamTemplate; actions?: ReactNode }) {
  const { t } = useTranslation('teamTemplates');
  const items = templateCounts(template);
  return (
    <div data-testid="template-card" aria-label={template.name} role="group" className={cn(SETTINGS_CARD_CLASS, 'flex items-start gap-4 p-4')}>
      <div className="min-w-0 flex-1">
        <div className="truncate text-14 font-medium text-[var(--text-primary)]">{template.name}</div>
        {template.description && <p className="mt-0.5 line-clamp-2 text-13 text-[var(--text-secondary)]">{template.description}</p>}
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-12 text-[var(--text-tertiary)]">
          {template.published_by_name && <span>{t('card.by', { name: template.published_by_name })}</span>}
          {template.source_space_name && <span>{t('card.from', { name: template.source_space_name })}</span>}
          <span>{t('card.installs', { count: template.install_count ?? 0 })}</span>
        </div>
        {items.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {items.map(({ kind, n }) => (
              <span key={kind} className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-12 text-[var(--text-secondary)]">
                {t(`count.${kind}`, { count: n })}
              </span>
            ))}
          </div>
        )}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}
