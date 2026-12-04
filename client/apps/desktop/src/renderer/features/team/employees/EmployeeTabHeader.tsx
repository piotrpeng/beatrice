import type { ReactNode } from 'react';

/** 员工二级页共用页头；操作和保存状态留在同一行，说明放在标题下面。 */
export function EmployeeTabHeader({ title, hint, children }: { title: string; hint?: string; children?: ReactNode }) {
  return (
    <header data-employee-tab-header className="flex flex-col gap-1">
      <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="min-w-0 flex-1 break-words text-16 font-semibold leading-6 text-[var(--settings-section-title)]">{title}</h2>
        {children && <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">{children}</div>}
      </div>
      {hint && <p className="text-12 leading-[1.4] text-[var(--text-secondary)]">{hint}</p>}
    </header>
  );
}
