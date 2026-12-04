// 额度页：接下来 5 小时的重置时间轴。每个本档用过额度的账号按重置时刻放一个点，颜色是已用比例；
// 点越靠左越快恢复，红点靠右说明还要卡很久。
import type { TokenQuotaRow } from "../../api";
import { Section } from "../../components/ui";

const WINDOW = 5 * 3600 * 1000;

export const quotaRatio = (r: TokenQuotaRow): number | null =>
  r.node_missing ? null : r.token_quota_used_percent != null ? r.token_quota_used_percent : r.token_quota_limit ? (r.token_quota_used / r.token_quota_limit) * 100 : null;

export function ResetLine({ rows, nameOf }: { rows: TokenQuotaRow[]; nameOf: (r: TokenQuotaRow) => string }) {
  const now = Date.now();
  const pts = rows
    .filter((r) => r.token_quota_resets_at && r.token_quota_resets_at * 1000 > now && r.token_quota_used > 0)
    .map((r) => ({ r, at: r.token_quota_resets_at! * 1000, pct: quotaRatio(r) }))
    .sort((a, b) => a.at - b.at);
  const tone = (p: number | null) => (p === null ? "off" : p >= 99 ? "bad" : p >= 80 ? "warn" : "ok");
  const blocked = pts.filter((p) => (p.pct ?? 0) >= 99);
  const left = (at: number) => `${Math.min(100, ((at - now) / WINDOW) * 100)}%`;
  const hm = (ms: number) => (ms >= 3600000 ? `${Math.floor(ms / 3600000)} 小时 ${Math.round((ms % 3600000) / 60000)} 分` : `${Math.max(1, Math.round(ms / 60000))} 分钟`);
  return (
    <Section
      title="接下来 5 小时谁会被卡住"
      desc={
        !pts.length
          ? "本档暂无账号使用额度"
          : blocked.length
            ? `${blocked.length} 个账号已用满，统一在 ${hm(blocked[0].at - now)} 后恢复`
            : `${pts.length} 个账号的额度在计时，没有人用满；统一在 ${hm(pts[0].at - now)} 后重置`
      }
    >
      <div className="rl">
        <div className="rl-axis">
          {[0, 1, 2, 3, 4, 5].map((h) => <span key={h} style={{ left: `${h * 20}%` }}>{h === 0 ? "现在" : `+${h} 小时`}</span>)}
        </div>
        <div className="rl-track">
          {[1, 2, 3, 4].map((h) => <i key={h} className="rl-tick" style={{ left: `${h * 20}%` }} />)}
          {pts.map(({ r, at, pct }, i) => (
            <span key={r.user_id} className={`rl-dot ${tone(pct)}`} style={{ left: left(at), top: `${12 + (i % 3) * 16}px` }} title={`${nameOf(r)}：已用 ${pct === null ? "?" : Math.round(pct)}%，${hm(at - now)}后重置`}>
              <em>{nameOf(r)}</em>
            </span>
          ))}
        </div>
        <div className="rl-legend">
          <span><i className="ok" />还有余量</span>
          <span><i className="warn" />用了 80% 以上</span>
          <span><i className="bad" />已用满，等重置</span>
        </div>
      </div>
    </Section>
  );
}
