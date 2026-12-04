// 漏斗：每一级一块竖条（高度按占第一级的比例），级与级之间用梯形连起来，形状本身就看得出在哪一步掉得多；
// 梯形下方写「掉了几个」，点它筛出掉队的那批。
import { ReactNode } from "react";

export type FunnelStep = { key: string; label: string; value: number; hint?: ReactNode };
export type FunnelDrop = { key: string; label: string; value: number };

const H = 116;
const BAR = 58; // 每列 100 宽里竖条占 58，其余是到下一级的梯形

export function Funnel({
  steps,
  drops,
  active,
  onPick,
}: {
  steps: FunnelStep[];
  /** drops[i] 是 steps[i] → steps[i+1] 之间掉队的那批；value 为 0 不显示 */
  drops: (FunnelDrop | null)[];
  active?: string;
  onPick?: (key: string) => void;
}) {
  const top = Math.max(1, steps[0]?.value || 0);
  const n = steps.length;
  const h = (v: number) => (v ? Math.max(8, (v / top) * H) : 2);
  const y = (v: number) => (H - h(v)) / 2;
  const cols = { gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` };
  return (
    <div className="funnel">
      <div className="funnel-heads" style={cols}>
        {steps.map((s, i) => (
          <button key={s.key} type="button" className={`funnel-head${active === s.key ? " on" : ""}`} onClick={() => onPick?.(s.key)} disabled={!onPick}>
            <span className="funnel-l">{s.label}</span>
            <b>{s.value}</b>
            <em>
              {i === 0 ? "起点" : steps[0].value ? `占起点 ${Math.round((s.value / top) * 100)}%` : "—"}
              {s.hint && <> · {s.hint}</>}
            </em>
          </button>
        ))}
      </div>
      <svg className="funnel-svg" viewBox={`0 0 ${n * 100} ${H}`} preserveAspectRatio="none" aria-hidden>
        {steps.map((s, i) => {
          const x = i * 100 + 2;
          const next = steps[i + 1];
          return (
            <g key={s.key} className={active === s.key ? "on" : ""} onClick={() => onPick?.(s.key)}>
              <rect className="funnel-rect" x={x} y={y(s.value)} width={BAR} height={h(s.value)} rx={3} />
              {next && (
                <polygon
                  className={`funnel-trap${drops[i]?.value ? " lost" : ""}${drops[i] && active === drops[i]!.key ? " on" : ""}`}
                  points={`${x + BAR},${y(s.value)} ${x + 100},${y(next.value)} ${x + 100},${y(next.value) + h(next.value)} ${x + BAR},${y(s.value) + h(s.value)}`}
                />
              )}
            </g>
          );
        })}
      </svg>
      <div className="funnel-drops" style={cols}>
        {steps.map((s, i) => {
          const d = drops[i];
          return (
            <span key={s.key} className="funnel-drop-cell">
              {d && d.value > 0 && (
                <button type="button" className={`funnel-drop${active === d.key ? " on" : ""}`} onClick={() => onPick?.(d.key)} disabled={!onPick} title={`点开看是哪 ${d.value} 个`}>
                  <span>−{d.value}</span>
                  {d.label}
                </button>
              )}
            </span>
          );
        })}
      </div>
    </div>
  );
}
