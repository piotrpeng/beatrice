import { useCallback, useEffect, useRef, useState } from 'react';
import type { FocusEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import type { ContextUsageData } from '@cindy/maker-core';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { contextUsagePercent } from '@/lib/contextWindow';
import { cn } from '@/lib/utils';

const OPEN_DELAY_MS = 0;
const CLOSE_DELAY_MS = 180;

interface ContextCapacityHoverProps {
  contextTokens: number;
  contextWindow: number;
  cacheStats: ContextUsageData['cacheStats'] | null;
  hoverActive?: boolean;
  onHoverActivate?: () => void;
  onCompact?: () => void;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}K`;
  }
  return String(Math.round(Math.max(0, value)));
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0%';
  if (value >= 99.95) return '100%';
  return `${value.toFixed(1).replace(/\.0$/, '')}%`;
}

export function ContextCapacityHover({
  contextTokens,
  contextWindow,
  cacheStats,
  hoverActive = true,
  onHoverActivate,
  onCompact,
}: ContextCapacityHoverProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openSourceRef = useRef<'hover' | 'focus' | null>(null);

  const usedTokens = Math.max(0, contextTokens);
  const percentage = contextUsagePercent(contextTokens, contextWindow);
  const roundedPercentage = Math.round(percentage);
  const fillColor = percentage > 90
    ? 'var(--quota-bar-crit)'
    : percentage > 70
      ? 'var(--quota-bar-warn)'
      : 'var(--quota-bar-fill)';

  const clearTimer = useCallback((ref: typeof openTimerRef) => {
    if (ref.current) {
      clearTimeout(ref.current);
      ref.current = null;
    }
  }, []);

  const openFromFocus = useCallback(() => {
    clearTimer(closeTimerRef);
    clearTimer(openTimerRef);
    openSourceRef.current = 'focus';
    setOpen(true);
  }, [clearTimer]);

  const scheduleOpen = useCallback(() => {
    onHoverActivate?.();
    clearTimer(closeTimerRef);
    if (open && openSourceRef.current === 'hover') return;
    clearTimer(openTimerRef);
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      openSourceRef.current = 'hover';
      setOpen(true);
    }, OPEN_DELAY_MS);
  }, [clearTimer, onHoverActivate, open]);

  const scheduleClose = useCallback(() => {
    clearTimer(openTimerRef);
    clearTimer(closeTimerRef);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      openSourceRef.current = null;
      setOpen(false);
    }, CLOSE_DELAY_MS);
  }, [clearTimer]);

  useEffect(() => {
    if (hoverActive) return;
    clearTimer(openTimerRef);
    clearTimer(closeTimerRef);
    if (openSourceRef.current !== 'hover') return;
    openSourceRef.current = null;
    setOpen(false);
  }, [clearTimer, hoverActive]);

  useEffect(() => () => {
    clearTimer(openTimerRef);
    clearTimer(closeTimerRef);
  }, [clearTimer]);

  const cacheHitRate = cacheStats?.session.hitRate ?? null;

  const size = 20;
  const strokeWidth = 2.5;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (circumference * roundedPercentage) / 100;
  const triggerLabel = contextWindow > 0
    ? t('ccAgent.layout.contextRing.summary', {
        used: formatTokens(usedTokens),
        total: formatTokens(contextWindow),
        pct: roundedPercentage,
      })
    : t('ccAgent.layout.contextRing.noData');

  const ring: ReactNode = (
    <>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--quota-bar-track)" strokeWidth={strokeWidth} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={fillColor}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <span className="text-12 font-medium leading-none tabular-nums" style={{ color: fillColor }}>
        {roundedPercentage}%
      </span>
    </>
  );

  const triggerProps = {
    onMouseEnter: scheduleOpen,
    onMouseLeave: scheduleClose,
    onFocus: openFromFocus,
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.parentElement?.contains(event.relatedTarget)) scheduleClose();
    },
  };

  const trigger = onCompact ? (
    <button
      type="button"
      onClick={(event: ReactMouseEvent) => {
        event.preventDefault();
        onCompact();
      }}
      aria-label={`${triggerLabel}. ${t('ccAgent.layout.contextRing.compactHint')}`}
      className="flex shrink-0 cursor-pointer items-center gap-1 transition-opacity hover:opacity-75 active:opacity-60"
      {...triggerProps}
    >
      {ring}
    </button>
  ) : (
    <div
      role="status"
      tabIndex={0}
      aria-label={triggerLabel}
      className="flex shrink-0 items-center gap-1 outline-none"
      {...triggerProps}
    >
      {ring}
    </div>
  );

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) openSourceRef.current = null;
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          // 关闭时不要把焦点打回圆环，否则 onFocus 会立刻把卡片再打开。
          event.preventDefault();
        }}
        onMouseEnter={() => clearTimer(closeTimerRef)}
        onMouseLeave={scheduleClose}
        data-testid="context-capacity-hover"
        className="w-[320px] rounded-[9px] border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-3 text-[var(--text-primary)] shadow-xl"
      >
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-13 font-medium">{t('ccAgent.layout.contextRing.capacity')}</span>
          <span className="text-12 tabular-nums text-[var(--text-secondary)]">
            {formatTokens(usedTokens)} / {formatTokens(contextWindow)} ({formatPercent(percentage)})
          </span>
        </div>

        <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-[var(--quota-bar-track)]">
          <span className="h-full" style={{ width: `${Math.min(100, percentage)}%`, backgroundColor: fillColor }} />
        </div>

        <div className={cn('mt-3 flex items-center justify-between border-t border-[var(--border-default)] pt-3 text-12', cacheHitRate == null && 'text-[var(--text-secondary)]')}>
          <span>{t('ccAgent.layout.contextRing.averageCacheHitRate')}</span>
          <span className="tabular-nums text-[var(--text-secondary)]">
            {cacheHitRate == null ? t('ccAgent.layout.contextRing.notAvailable') : formatPercent(cacheHitRate * 100)}
          </span>
        </div>
      </PopoverContent>
    </Popover>
  );
}
