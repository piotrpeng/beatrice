// 排行卡：名次、名称、占比条，下一行写占比、涨跌和费用。用量页、概览共用。
import { ReactNode } from "react";
import { EmptyState, Section } from "../../components/ui";
import { fmt, fmtCost, fmtExact } from "./format";
import { Delta, pctChange } from "./trend";

export type RankItem = { key: string; name: ReactNode; sub?: ReactNode; tokens: number; cost: number; prev?: number | null };

/** 排行卡：前 5 名，名次、名称、占比条、Token 和费用。 */
export function RankCard({ title, items, empty, actions, limit = 5 }: { title: ReactNode; items: RankItem[]; empty: string; actions?: ReactNode; limit?: number }) {
  const sum = items.reduce((a, r) => a + r.tokens, 0);
  const top = [...items].sort((a, b) => b.tokens - a.tokens).slice(0, limit);
  const max = Math.max(1, ...top.map((r) => r.tokens));
  return (
    <Section title={title} actions={actions} className="rank-card">
      {top.length ? (
        <ol className="rank5">
          {top.map((r, i) => (
            <li key={r.key}>
              <span className={`rank5-no n${i + 1}`}>{i + 1}</span>
              <span className="rank5-main">
                <span className="rank5-top">
                  <span className="rank5-name">{r.name}</span>
                  <b title={`${fmtExact(r.tokens)} Token`}>{fmt(r.tokens)}</b>
                </span>
                <span className="rank5-track"><i style={{ width: `${Math.max(2, (r.tokens / max) * 100)}%` }} /></span>
                <span className="rank5-sub">
                  <span>{r.sub}{sum > 0 && <> · 占 {((r.tokens / sum) * 100).toFixed(r.tokens / sum >= 0.1 ? 0 : 1)}%</>}</span>
                  <span>{r.prev != null && (r.prev < r.tokens * 0.02 ? <span className="delta up"><b>新增</b></span> : <Delta value={pctChange(r.tokens, r.prev)} label="" />)} {fmtCost(r.cost)}</span>
                </span>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <EmptyState>{empty}</EmptyState>
      )}
    </Section>
  );
}

