// Modified by the Kwork project.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import './effort-slider.css';

import { cn } from '@/lib/utils';
import type { Effort } from '@/lib/userPreferences.types';

function markerLeft(percent: number): string {
  return `clamp(var(--effort-thumb-radius), ${percent}%, calc(100% - var(--effort-thumb-radius)))`;
}

/** Shows the current effort and commits the nearest supported stop on pointer release. */
export function EffortSlider({
  stops,
  value,
  recommended,
  labelOf,
  onChange,
  disabled = false,
}: {
  /** 该 (模型, 引擎) 支持的档位,低 → 高。长度必须 ≥2。 */
  stops: readonly Effort[];
  /** 当前生效档位;不在 stops 里时回落到首档位置(调用方通常已收敛过)。 */
  value: Effort | null;
  /** 推荐档(目录 defaultEffort);在当前档位的提示中标注。 */
  recommended?: Effort | null;
  /** 档位 → 显示文案(i18n,绝不入库)。 */
  labelOf: (effort: Effort) => string;
  onChange: (effort: Effort) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const trackRef = useRef<HTMLDivElement>(null);
  // 拖动中的连续坐标(0..n-1)。null = 未拖动,一切按 value 渲染。
  const [dragPos, setDragPos] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const pointerIdRef = useRef<number | null>(null);

  const stopsKey = stops.join(',');
  useEffect(() => {
    setDragging(false);
    pointerIdRef.current = null;
    setDragPos(null);
  }, [stopsKey]);

  const lastIndex = Math.max(0, stops.length - 1);
  const valueIndex = Math.max(0, value ? stops.indexOf(value) : -1);
  const activeIndex = dragPos === null ? valueIndex : Math.round(dragPos);
  const activeStop = stops[Math.min(lastIndex, Math.max(0, activeIndex))] ?? stops[0];
  const position = dragPos ?? valueIndex;
  const percent = lastIndex > 0 ? (position / lastIndex) * 100 : 0;
  const label = activeStop ? labelOf(activeStop) : '';
  const topTier = activeStop === 'max' || activeStop === 'ultra';
  const recommendation =
    recommended && activeStop === recommended
      ? [label, t('newChat.modelSelector.unified.recommended')].join(' · ')
      : undefined;

  const positionFromEvent = useCallback(
    (clientX: number): number => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) return valueIndex;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return ratio * lastIndex;
    },
    [lastIndex, valueIndex],
  );

  const commit = useCallback(
    (index: number) => {
      const next = stops[Math.min(lastIndex, Math.max(0, index))];
      if (next && next !== value) onChange(next);
    },
    [lastIndex, onChange, stops, value],
  );

  // Finish the gesture even if the pointer leaves the track before release.
  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== pointerIdRef.current || disabled) return;
      setDragPos(positionFromEvent(event.clientX));
    };
    const onUp = (event: PointerEvent) => {
      if (event.pointerId !== pointerIdRef.current) return;
      pointerIdRef.current = null;
      const index = Math.round(positionFromEvent(event.clientX));
      setDragging(false);
      // 先落值再清连续坐标:清早了会先闪回旧档再跳到新档。
      if (!disabled) commit(index);
      setDragPos(null);
    };
    const onCancel = (event?: PointerEvent | Event) => {
      if (event && 'pointerId' in event && event.pointerId !== pointerIdRef.current) return;
      pointerIdRef.current = null;
      setDragging(false);
      setDragPos(null);
    };
    if (disabled) onCancel();
    const track = trackRef.current;
    track?.addEventListener('lostpointercapture', onCancel);
    window.addEventListener('blur', onCancel);
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    return () => {
      track?.removeEventListener('lostpointercapture', onCancel);
      window.removeEventListener('blur', onCancel);
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
    };
  }, [commit, disabled, dragging, positionFromEvent]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0 || event.isPrimary === false || pointerIdRef.current !== null) return;
    pointerIdRef.current = event.pointerId;
    event.currentTarget.focus();
    // Preserve the gesture even if it crosses another model's hover target.
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
    setDragging(true);
    // 按下只预览最近档，松手提交最终档位。提前提交会把一次拖动拆成两笔写入，
    // 慢回执时可能只落下起点，或被后完成的旧请求覆盖终点。
    setDragPos(Math.round(positionFromEvent(event.clientX)));
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const delta =
      event.key === 'ArrowRight' || event.key === 'ArrowUp'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowDown'
          ? -1
          : event.key === 'Home'
            ? -lastIndex
            : event.key === 'End'
              ? lastIndex
              : 0;
    if (delta === 0) return;
    event.preventDefault();
    event.stopPropagation();
    commit(Math.min(lastIndex, Math.max(0, valueIndex + delta)));
  };

  return (
    <div className={cn('min-w-0 flex-1', disabled && 'opacity-50')}>
      <div className="flex items-baseline justify-between gap-2 text-12">
        <span className="text-[var(--cmd-palette-item-meta)]">
          {t('newChat.modelSelector.effortLabel')}
        </span>
        <span title={recommendation} className="text-right font-semibold text-[var(--model-item-text)]">
          {label}
        </span>
      </div>
      <div
        ref={trackRef}
        role="slider"
        data-dragging={dragging || undefined}
        data-top-tier={topTier || undefined}
        data-flowing={topTier || activeStop === 'high' || activeStop === 'xhigh' || undefined}
        tabIndex={disabled ? -1 : 0}
        aria-label={t('newChat.modelSelector.effortLabel')}
        aria-valuemin={0}
        aria-valuemax={lastIndex}
        aria-valuenow={activeIndex}
        aria-valuetext={recommendation ?? label}
        aria-disabled={disabled}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        className="cindy-effort-slider relative flex h-8 touch-none items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <div aria-hidden className="cindy-effort-track">
          <div className="cindy-effort-fill" style={{ width: percent + '%' }} />
          {stops.map((stop, index) => (
            <span
              key={stop}
              data-active={index <= activeIndex ? 'true' : undefined}
              className="cindy-effort-tick"
              style={{ left: markerLeft(lastIndex > 0 ? (index / lastIndex) * 100 : 0) }}
            />
          ))}
        </div>
        <div
          aria-hidden
          className="cindy-effort-thumb"
          style={{ left: markerLeft(percent) }}
        />
      </div>
    </div>
  );
}
