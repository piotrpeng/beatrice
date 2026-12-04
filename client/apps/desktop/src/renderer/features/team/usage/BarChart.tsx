/**
 * 用量柱状图（纯 div，不引图表库），视觉照 Solo 设置 → 用量历史的「近 30 天每日」柱图：
 * 左侧 Y 轴刻度 + 半透明参考线、2px 圆角柱、零值日留 2px 底格、同一配色；
 * 纵轴至少两档、最高一档不低于最大值（niceScale；时长这类由调用方传 scale + tickFormat）；
 * 给了 series 就按段堆叠（如运行的成功 / 失败 / 已停止），上方一行图例，浮层逐段列数；
 * 全是 0 时图中间写 emptyText，不只留一排灰短横。
 * 悬停即时出深色浮层（日期 + 数值），不用要等一秒的原生 title；浮层贴着图表区顶部放在柱子旁边（右半边的柱子放左侧），
 * 不伸出图表、不盖住卡片标题行的切换。柱宽有上限，「1 天」只有一根柱子时不会铺满整张图；
 * 柱子多时只给首、中、尾打日期标签，首尾两个夹在图表区里，不伸出卡片。
 */
import '@/components/settings/usage/usageCharts.css';

import { useState } from 'react';

import { niceScale, type Bucket, type Scale } from './model';

const MAX_BAR_PX = 28;

export interface Series {
  label: string;
  color: string;
}

export function BarChart({
  buckets,
  format,
  height = 140,
  tone = 'default',
  integer = false,
  scale,
  tickFormat,
  series,
  showLegend = true,
  emptyText,
  ariaLabel,
}: {
  buckets: Bucket[];
  format: (v: number) => string;
  height?: number;
  tone?: 'default' | 'error';
  /** 计数类（运行次数）：刻度只取整数 */
  integer?: boolean;
  /** 纵轴刻度，不给就按最大值算 niceScale */
  scale?: Scale;
  /** 刻度文字，不给就用 format */
  tickFormat?: (v: number) => string;
  /** 堆叠的各段（与 bucket.parts 一一对应） */
  series?: Series[];
  /** 隐藏图例时仍保留空间，切换指标时图表位置不动。 */
  showLegend?: boolean;
  /** 全为 0 时图中间的一句话 */
  emptyText?: string;
  ariaLabel: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(0, ...buckets.map((b) => b.value));
  const { top, ticks } = scale ?? niceScale(max, integer);
  const tick = tickFormat ?? format;
  const labelAt = new Set([0, Math.floor((buckets.length - 1) / 2), buckets.length - 1]);
  const color = tone === 'error' ? 'var(--error-fg)' : 'var(--usage-model-1)';
  const hovered = active === null ? undefined : buckets[active];
  const at = active === null ? 0 : (active + 0.5) / buckets.length;
  const px = (v: number) => (top > 0 ? (v / top) * height : 0);

  return (
    <div>
      {series && series.length > 0 && (
        <div aria-hidden={!showLegend || undefined} className={`mb-2 flex flex-wrap justify-end gap-x-3 gap-y-1 text-12 text-[var(--text-secondary)]${showLegend ? '' : ' invisible'}`}>
          {series.map((s) => (
            <span key={s.label} className="inline-flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-[2px]" style={{ backgroundColor: s.color }} />
              {s.label}
            </span>
          ))}
        </div>
      )}
      <div role="img" aria-label={emptyText && max === 0 ? `${ariaLabel} · ${emptyText}` : ariaLabel} className="flex gap-1.5">
        {ticks.length > 0 && (
          <div className="relative min-w-[5ch] shrink-0 text-11 leading-none" style={{ height }}>
            {/* 撑开刻度列：宽度跟最长的刻度文字走（「10 分钟」比「5」宽），不伸出卡片 */}
            <span aria-hidden className="invisible block h-0 whitespace-nowrap tabular-nums">
              {ticks.map(tick).reduce((a, b) => (b.length > a.length ? b : a), '')}
            </span>
            {ticks.map((v) => (
              <span
                key={v}
                className="absolute right-0 translate-y-1/2 whitespace-nowrap text-11 leading-none tabular-nums text-[var(--text-tertiary)]"
                style={{ bottom: px(v) }}
              >
                {tick(v)}
              </span>
            ))}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="relative" style={{ height }} onPointerLeave={() => setActive(null)}>
            {ticks.map((v) => (
              <div
                key={v}
                className="absolute inset-x-0 border-t border-[var(--border-default)] opacity-50"
                style={{ bottom: px(v) }}
              />
            ))}
            <div className="absolute inset-0 flex items-end gap-[3px]">
              {buckets.map((b, i) => {
                const h = top > 0 && b.value > 0 ? Math.max(3, Math.round(px(b.value))) : 2;
                const parts = series && b.parts && b.value > 0 ? b.parts : null;
                return (
                  <div
                    key={b.key}
                    data-testid="usage-bar"
                    onPointerEnter={() => setActive(i)}
                    className="flex h-full min-w-0 flex-1 items-end justify-center"
                  >
                    <div
                      className="flex w-full flex-col-reverse overflow-hidden rounded-[2px] transition-opacity"
                      style={{
                        maxWidth: MAX_BAR_PX,
                        height: h,
                        backgroundColor: parts ? undefined : b.value > 0 ? color : 'var(--surface-chip)',
                        opacity: active !== null && active !== i ? 0.55 : 1,
                      }}
                    >
                      {parts?.map((v, j) =>
                        v > 0 ? (
                          <div key={j} data-testid="usage-bar-part" data-series={series?.[j]?.label}
                            style={{ flexGrow: v, flexBasis: 0, backgroundColor: series?.[j]?.color }} />
                        ) : null,
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {emptyText && max === 0 && (
              <p className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center text-12 text-[var(--text-tertiary)]">
                {emptyText}
              </p>
            )}
            {hovered && (
              <div
                aria-hidden
                data-testid="usage-bar-tooltip"
                className="pointer-events-none absolute top-0 z-10 w-max max-w-[240px] select-none rounded-xl bg-[var(--tooltip-bg)] px-3 py-2.5 text-[var(--tooltip-text)]"
                style={
                  at > 0.5
                    ? { right: `calc(${(1 - at) * 100}% + 10px)` }
                    : { left: `calc(${at * 100}% + 10px)` }
                }
              >
                <div className="text-11 leading-none opacity-60">{hovered.key}</div>
                <div className="mt-1.5 text-16 font-medium leading-none tabular-nums">{format(hovered.value)}</div>
                {series && hovered.parts && hovered.value > 0 && (
                  <div className="mt-2 flex flex-col gap-1 text-12 leading-none">
                    {series.map((s, j) =>
                      (hovered.parts?.[j] ?? 0) > 0 ? (
                        <span key={s.label} className="inline-flex items-center gap-1.5">
                          <span aria-hidden className="size-2 rounded-[2px]" style={{ backgroundColor: s.color }} />
                          <span className="opacity-70">{s.label}</span>
                          <span className="ml-auto pl-3 tabular-nums">{format(hovered.parts?.[j] ?? 0)}</span>
                        </span>
                      ) : null,
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="relative mt-1.5 h-[14px] text-11 leading-[14px] tabular-nums text-[var(--text-tertiary)]">
            {buckets.map((b, i) =>
              labelAt.has(i) ? (
                // 标签都是「MM-DD」5 个等宽字：以柱子中心居中，再夹在图表区里，首尾不伸出卡片
                <span
                  key={b.key}
                  className="absolute top-0 w-[5ch] whitespace-nowrap text-center"
                  style={{ left: `clamp(0px, calc(${((i + 0.5) / buckets.length) * 100}% - 2.5ch), calc(100% - 5ch))` }}
                >
                  {b.label}
                </span>
              ) : null,
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
