// 额度水位：5 小时额度用掉的比例分布，额度页顶部用。
import type { TokenQuotaRow } from "../../api";
import { Meter } from "../../components/ui";

export /** 额度水位：按 5 小时额度用掉的比例分 10 档，看有多少账号挤在高位。 */
function QuotaLevels({ rows }: { rows: TokenQuotaRow[] }) {
  const ratios = rows
    .filter((r) => !r.node_missing && r.token_quota_limit)
    .map((r) => (r.token_quota_used_percent != null ? r.token_quota_used_percent : (r.token_quota_used / (r.token_quota_limit || 1)) * 100));
  const buckets = Array.from({ length: 10 }, (_, i) => ratios.filter((v) => Math.min(9, Math.floor(Math.max(0, v) / 10)) === i).length);
  const max = Math.max(1, ...buckets);
  const high = ratios.filter((v) => v >= 80).length;
  const avg = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 0;
  const unlimited = rows.filter((r) => !r.node_missing && !r.token_quota_limit).length;
  const resets = rows.map((r) => r.token_quota_resets_at).filter((v): v is number => !!v && v * 1000 > Date.now());
  const soon = resets.length ? Math.min(...resets) * 1000 - Date.now() : null;
  return (
    <div className="ql">
      <div className="ql-head">
        <div>
          <span className="ql-k">有上限的账号</span>
          <b>{ratios.length}</b>
        </div>
        <div>
          <span className="ql-k">平均已用</span>
          <b>{Math.round(avg)}%</b>
        </div>
        <div>
          <span className="ql-k">80% 以上</span>
          <b className={high ? "warn" : ""}>{high}</b>
        </div>
      </div>
      {ratios.length < 6 ? (
        <ul className="ql-list">
          {rows
            .filter((r) => !r.node_missing && r.token_quota_limit)
            .map((r) => ({ r, v: r.token_quota_used_percent != null ? r.token_quota_used_percent : (r.token_quota_used / (r.token_quota_limit || 1)) * 100 }))
            .sort((a, b) => b.v - a.v)
            .map(({ r, v }) => (
              <li key={r.user_id}>
                <span className="ql-name">{r.username}</span>
                <Meter value={v} fill warnAt={79} badAt={99} />
              </li>
            ))}
          {!ratios.length && <li className="faint">没有设了上限的账号</li>}
        </ul>
      ) : (<>
      <div className="ql-bars" role="img" aria-label="额度使用分布">
        {buckets.map((c, i) => (
          <span key={i} className={`ql-bar ${i >= 9 ? "bad" : i >= 7 ? "warn" : "ok"}${c ? "" : " empty"}`} title={`已用 ${i * 10}%–${i * 10 + 10}%：${c} 个账号`}>
            <i style={{ height: c ? `${Math.max(12, (c / max) * 100)}%` : "18%" }} />
            {c > 0 && <em>{c}</em>}
          </span>
        ))}
      </div>
      <div className="ql-axis"><span>0%</span><span>50%</span><span>100%</span></div>
      </>)}
      <p className="ql-note">{soon !== null ? `最早一档 ${soon >= 3600000 ? `${Math.floor(soon / 3600000)} 小时 ` : ""}${Math.max(1, Math.round((soon % 3600000) / 60000))} 分钟后重置` : "当前没有正在计时的额度窗口"}{unlimited ? `；另有 ${unlimited} 个账号不限额` : ""}</p>
    </div>
  );
}
