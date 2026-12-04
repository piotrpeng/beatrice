import type { ReactNode } from 'react';

/** 应用设置与团队设置的页标题；卡片外的小节标题使用 SETTINGS_SECTION_TITLE_CLASS。 */
export function SettingsPageHeader({ title, id, children }: { title: ReactNode; id?: string; children?: ReactNode }) {
  return (
    <div data-settings-page-header className="flex min-h-8 min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-2">
      <h2 id={id} className="min-w-0 break-words text-20 font-medium leading-[1.2] text-[var(--settings-section-title)]">{title}</h2>
      {children}
    </div>
  );
}
