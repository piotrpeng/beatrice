import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

export function IssueDetailContent({ children }: { children: ReactNode }) {
  return <div className="mx-auto max-w-3xl px-6 py-4">{children}</div>;
}

export function IssueDiscussion({ actions, children, timeline = false }: {
  actions?: ReactNode;
  children: ReactNode;
  timeline?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  return (
    <section className="mt-8" aria-label={t('detail.activity')}
      data-timeline-end={timeline ? '' : undefined} data-timeline-find={timeline ? '' : undefined}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">{t('detail.activity')}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
