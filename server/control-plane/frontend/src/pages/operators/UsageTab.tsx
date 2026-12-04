import { useCallback, useEffect, useRef, useState } from "react";
import { getOperatorNodeUsage, listTokenQuotaResets, type AdminData, type TokenQuotaReset } from "../../api";
import { QuotaResetList } from "../../components/QuotaReset";
import { barLabelStep, EmptyState, Field, Fields, Section, Stat, Stats } from "../../components/ui";
import { IconRefresh, IconSpark, IconUsage } from "../../icons";
import { enumLabel } from "../../labels";
import { message } from "../operatorShared";
import { fmtTime, obj, pick, rowsOf, tokens } from "./data";
import type { DetailCtx } from "./types";

const usd = (v: unknown) => (v != null ? `$${Number(v).toFixed(4)}` : "-");

export default function UsageTab({ ctx }: { ctx: DetailCtx }) {
  const { token, operator } = ctx;
  const [days, setDays] = useState(30);
  const [usage, setUsage] = useState<AdminData>({});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    try {
      const result = await getOperatorNodeUsage(token, operator.id, days);
      if (id === requestId.current) {
        setUsage(result);
        setError("");
      }
    } catch (e) {
      if (id === requestId.current) setError(`单账号用量不可用：${message(e)}`);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [token, operator.id, days, ctx.rev]);
  useEffect(() => void load(), [load]);
  const [resets, setResets] = useState<TokenQuotaReset[] | null>(null);
  const [resetsError, setResetsError] = useState(false);
  useEffect(() => {
    let live = true;
    listTokenQuotaResets(token, operator.id)
      .then((r) => { if (live) { setResets(r.resets); setResetsError(false); } })
      .catch(() => { if (live) { setResets([]); setResetsError(true); } });
    return () => { live = false; };
  }, [token, operator.id, ctx.rev]);

  const totals = obj(pick(usage, "totals"));
  const daily = rowsOf(usage, "daily");
  const turns = rowsOf(usage, "recent_turns");
  const maxDay = Math.max(1, ...daily.map((d) => Number(d.total_tokens || 0)));

  return (
    <div className="acc-pane">
      {error && <p className="resource-warning">{error}</p>}
      <Section
        title="用量汇总"
        actions={
          <>
            <select aria-label="统计范围" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={7}>近 7 天</option>
              <option value={30}>近 30 天</option>
              <option value={90}>近 90 天</option>
            </select>
            <button type="button" className="secondary sm" disabled={loading} onClick={() => void load()}><IconRefresh />刷新用量</button>
          </>
        }
      >
        <div className="acc-stack">
          <Stats>
            <Stat icon={<IconUsage />} label="总 Token" value={tokens(totals.total_tokens)} />
            <Stat icon={<span className="stat-cur">$</span>} label="费用" value={`$${Number(totals.total_cost_usd || 0).toFixed(4)}`} unit="美元" />
            <Stat icon={<IconSpark />} label="运行轮次" value={String(totals.turns || 0)} sub={`其中有用量记录 ${totals.turns_with_usage || 0}`} />
          </Stats>
          <div className="acc-minor">
            <Fields min={140}>
              <Field label="input">{tokens(totals.input_tokens)}</Field>
              <Field label="output">{tokens(totals.output_tokens)}</Field>
              <Field label="缓存命中">{tokens(totals.cache_read_tokens)}</Field>
              <Field label="缓存写入">{tokens(totals.cache_creation_tokens)}</Field>
            </Fields>
          </div>
        </div>
      </Section>

      <Section title="按日趋势" flush>
        <div className={daily.length ? "bars" : "bars bars-empty"}>
          {!daily.length && <EmptyState loading={loading}>节点未返回日趋势</EmptyState>}
          {daily.map((item, index) => {
            const n = Number(item.total_tokens || 0);
            const day = String(item.day || item.date || index);
            return (
              <div className="bar-col" key={day} title={`${day}: ${tokens(n)} Token`}>
                <div className="bar-plot"><div className="bar-fill" style={{ height: `${Math.max(Math.round((n / maxDay) * 100), n ? 2 : 0)}%` }} /></div>
                <div className="bar-label">{index % barLabelStep(daily.length) === 0 && <span>{day.length >= 5 ? day.slice(5) : day}</span>}</div>
              </div>
            );
          })}
        </div>
      </Section>

      <Section title="最近 turns" plain>
        <div className="table-wrap">
          <table>
            <thead><tr><th>时间</th><th>状态</th><th>模型</th><th>input</th><th>output</th><th>缓存命中</th><th>缓存写入</th><th>cost</th></tr></thead>
            <tbody>
              {turns.map((r, i) => (
                <tr key={String(r.id || i)}>
                  <td>{fmtTime(r.created_at)}</td><td>{enumLabel(r.status, "-")}</td><td className="mono">{r.model || "-"}</td>
                  <td>{r.input_tokens ?? "-"}</td><td>{r.output_tokens ?? "-"}</td><td>{r.cache_read_tokens ?? "-"}</td><td>{r.cache_creation_tokens ?? "-"}</td><td>{usd(r.total_cost_usd)}</td>
                </tr>
              ))}
              {!turns.length && <tr><td colSpan={8}><EmptyState>节点未返回 turn 记录</EmptyState></td></tr>}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="额度重置记录" desc="管理员「重置用量」只清当时那一档的已用量，上面的用量统计不受影响">
        {resetsError ? <p className="resource-warning">重置记录读取失败</p> : <QuotaResetList resets={resets} showAccount={false} />}
      </Section>
    </div>
  );
}
