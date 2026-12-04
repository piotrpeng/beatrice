/**
 * Team 左侧导航、切换器、命令面板共用的小件：导航行样式（与 Solo SidebarTopNav 同款胶囊行）、
 * 未读数徽标。
 */
import { forwardRef } from 'react';
import { NavLink, type NavLinkProps } from 'react-router-dom';

import { cn } from '@/lib/utils';

export const NAV_ROW_CLASS =
  'flex h-8 w-full items-center gap-2.5 rounded-full px-3 text-sm font-normal text-[var(--sidebar-nav-text)] transition-colors hover:bg-sidebar-item-hover';
export const NAV_ROW_ACTIVE_CLASS =
  'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)] hover:bg-sidebar-item-active';

type TeamNavLinkProps = Omit<NavLinkProps, 'className'> & { className?: string };

/** Tooltip 的 asChild 会合并 className，选中态的函数留在 NavLink 内部。 */
export const TeamNavLink = forwardRef<HTMLAnchorElement, TeamNavLinkProps>(function TeamNavLink(
  { className, ...props },
  ref,
) {
  return (
    <NavLink
      {...props}
      ref={ref}
      className={({ isActive }) => cn(NAV_ROW_CLASS, isActive && NAV_ROW_ACTIVE_CLASS, className)}
    />
  );
});

/**
 * 未读数徽标：实心胶囊，强调色底（同 CTA 按钮）。放在选中行上时 `inverted` 反过来用行的前景色当底、
 * 行底色当字，对比度跟行文字一样。0 不显示，超过 `max`（默认 99）显示 `max+`。
 */
export function UnreadBadge({
  count,
  inverted = false,
  max = 99,
  className,
}: {
  count: number;
  inverted?: boolean;
  max?: number;
  className?: string;
}) {
  if (!(count > 0)) return null;
  return (
    <span
      className={cn(
        'inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-11 font-semibold leading-none tabular-nums',
        inverted
          ? 'bg-[var(--sidebar-item-active-foreground)] text-sidebar-item-active'
          : 'bg-[var(--accent-cta-bg-pure)] text-[var(--accent-pure-cta-fg)]',
        className,
      )}
    >
      {count > max ? `${max}+` : count}
    </span>
  );
}
