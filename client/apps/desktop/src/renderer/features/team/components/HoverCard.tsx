/**
 * 悬停卡片的壳（照 Multica HoverCard）：鼠标停 0.5 秒打开、移开 0.15 秒关，移到卡片上不关；卡片不抢焦点。
 * 提及 / 外链卡片（comments/MentionHoverCard）和成员头像资料卡（members/MemberBits）共用。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';

const SHOW_DELAY = 500;
const HIDE_DELAY = 150;

/** 停 0.5 秒（`showDelay` 可改）打开、移开 0.15 秒关；移到卡片上取消关闭 */
export function useHoverOpen(showDelay = SHOW_DELAY) {
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const schedule = (next: boolean) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), next ? showDelay : HIDE_DELAY);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return { open, setOpen, schedule, keep: () => window.clearTimeout(timer.current) };
}

export const HOVER_CARD_CLASS = 'z-[10001] w-80 max-w-[calc(100vw-1rem)] p-3 text-xs';

export function HoverCard({
  label,
  card,
  children,
  delay,
  avatarTrigger = false,
}: {
  label: string;
  card: ReactNode;
  children: ReactNode;
  /** 悬停多久打开（毫秒），默认 500 */
  delay?: number;
  /** 只包头像时，触发器贴合头像边界，不受文字基线影响。 */
  avatarTrigger?: boolean;
}) {
  const hover = useHoverOpen(delay);
  return (
    <Popover open={hover.open} onOpenChange={hover.setOpen}>
      <PopoverAnchor asChild>
        <span
          className={avatarTrigger ? 'inline-flex shrink-0 items-center align-middle' : 'inline'}
          onMouseEnter={() => hover.schedule(true)}
          onMouseLeave={() => hover.schedule(false)}
        >
          {children}
        </span>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        role="dialog"
        aria-label={label}
        className={HOVER_CARD_CLASS}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onMouseEnter={hover.keep}
        onMouseLeave={() => hover.schedule(false)}
      >
        {card}
      </PopoverContent>
    </Popover>
  );
}
