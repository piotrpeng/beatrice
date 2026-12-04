/**
 * Team 的悬停提示（照 Multica packages/ui Tooltip：200ms 出现；带快捷键时文字后面跟键帽，见 issue-peek 的 ShortcutKeycaps）。
 * 全局 Tip 默认 500ms 是 Solo 的规格，Team 只在自己这层改，不动全局。
 *
 *   <TeamTip text={t('peek.next')} keys="J"><button aria-label={t('peek.next')}>…</button></TeamTip>
 *   <TeamTip text={null} disabledReason={disabled ? t('input.sendWaitUpload') : undefined}><button disabled>…</button></TeamTip>
 *
 * 只给按钮、图标这类「指上去想知道它是什么」的东西用；被截断的长文字仍用原生 title 看全文。
 * 提示框层级压在 Team 弹窗（z-[10000]）之上，弹窗里的按钮也看得见。
 */
import type { ComponentProps, ReactElement, ReactNode } from 'react';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { SessionOrdinalBadgeKbd } from '@/features/cc-agent/sidebar/sessionOrdinalBadges';

export const TEAM_TIP_DELAY = 200;

export function TeamTip({
  text,
  keys,
  children,
  contentClassName,
  ...props
}: Omit<ComponentProps<typeof Tip>, 'text' | 'delay' | 'children' | 'shortcut'> & { text: ReactNode; keys?: string | null; children: ReactElement }) {
  return (
    <Tip
      {...props}
      delay={TEAM_TIP_DELAY}
      contentClassName={cn('z-[10001]', contentClassName)}
      text={text}
      shortcut={keys ? <SessionOrdinalBadgeKbd label={keys} /> : null}
    >
      {children}
    </Tip>
  );
}
