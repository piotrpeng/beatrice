// 额度：逐账号用量与上限。默认上限在关键数字里点开就地改；账号上限在表格里点开就地改；勾选后底部批量条统一设 / 恢复。
// 数字员工没有自己的额度（用量记在叫它干活的人头上），不列在这里。
// 「重置用量」只清本档已用量（窗口和重置时间不动，用量统计不受影响），页头「重置记录」打开抽屉看最近的重置。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { listTokenQuotaResets, listTokenQuotas, setOperatorNodeTokenQuota, type TokenQuotaList, type TokenQuotaReset, type TokenQuotaRow } from "../api";
import { useAuth } from "../auth";
import { AccountLabel, accountName, accountSearchText, useAccountIndex } from "../components/AccountLabel";
import { QuotaResetList, useQuotaReset } from "../components/QuotaReset";
import { EmptyState, ErrorBar, InlineText, Meter, PageBody, PageHeader, Section, Segmented, Stat, Stats, toast, Toolbar } from "../components/ui";
import { QuotaSchedule } from "./insights/QuotaSchedule";
import Drawer from "./models/Drawer";
import { IconGauge, IconRefresh, IconSearch, IconSettings, IconUsage, IconUsers } from "../icons";

const toTokens = (m: string) => Math.round(Number(m) * 1e6);
import { errorMessage, notifyErr, saveSettings, tokens, useControlSettings } from "./models/common";
import "../styles/insights.css";
import { ResetLine } from "./insights/resetLine";
import { QuotaLevels } from "./insights/quotaLevels";

type Sort = "desc" | "asc" | "name";

const ratioOf = (row: TokenQuotaRow): number | null => {
  if (row.node_missing) return null;
  if (row.token_quota_used_percent != null) return row.token_quota_used_percent;
  return row.token_quota_limit ? (row.token_quota_used / row.token_quota_limit) * 100 : null;
};
const sourceOf = (row: TokenQuotaRow) => {
  if (row.node_missing) return "未下发到节点";
  if (row.token_quota_5h == null) return "跟随默认";
  return row.token_quota_5h === 0 ? "单独设置 · 不限" : "单独设置";
};

/** 就地编辑的输入（百万 Token）→ 上限：空 = 恢复跟随默认，0 = 不限；非法抛错，由 InlineText 报 toast 并回滚。 */
function parseLimit(text: string): number | null {
  if (text === "") return null;
  const m = Number(text);
  if (!Number.isFinite(m) || m < 0) throw new Error("请输入大于等于 0 的数字（百万 Token），0 为不限，留空恢复跟随默认");
  return toTokens(text);
}

/** 本档重置时间：HH:MM · 还有 N 分钟 / N 小时 M 分 */
function resetText(resetsAt: number | null): string {
  if (!resetsAt) return "";
  const at = new Date(resetsAt * 1000);
  const hm = at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const mins = Math.round((at.getTime() - Date.now()) / 60000);
  if (mins <= 0) return hm;
  return `${hm}（还有 ${mins >= 60 ? `${Math.floor(mins / 60)} 小时 ${mins % 60} 分` : `${mins} 分钟`}）`;
}

export default function QuotasPage() {
  const { token } = useAuth();
  const { settings, setSettings } = useControlSettings(token);
  const accounts = useAccountIndex();
  const searchOf = (r: TokenQuotaRow) => { const op = accounts.get(r.user_id); return op ? accountSearchText(op) : r.username.toLowerCase(); };
  const labelOf = (r: TokenQuotaRow) => { const op = accounts.get(r.user_id); return op ? accountName(op) : r.username; };
  const [data, setData] = useState<TokenQuotaList | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "near">("all");
  const [sort, setSort] = useState<Sort>("desc");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulkM, setBulkM] = useState("");
  const [bulkOpen, setBulkOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resets, setResets] = useState<TokenQuotaReset[] | null>(null);
  const [resetsOpen, setResetsOpen] = useState(false);
  const [resetsError, setResetsError] = useState(false);

  const savedDefaultM = String((settings?.token_quota?.quota_5h ?? 0) / 1e6);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      setData(await listTokenQuotas(token));
      setError("");
    } catch (e) {
      setError(`额度读取失败：${errorMessage(e)}`);
    } finally {
      setLoading(false);
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);
  const loadResets = useCallback(async () => {
    if (!token) return;
    try {
      setResets((await listTokenQuotaResets(token)).resets);
      setResetsError(false);
    } catch (e) {
      setResetsError(true);
      notifyErr(`重置记录读取失败：${errorMessage(e)}`);
    }
  }, [token]);
  useEffect(() => {
    if (resetsOpen) void loadResets();
  }, [resetsOpen, loadResets]);

  const rows = useMemo(() => (data?.operators || []).filter((r) => r.kind !== "ai"), [data]);

  const shown = useMemo(() => {
    const k = query.trim().toLowerCase();
    const list = rows.filter(
      (r) => (!k || searchOf(r).includes(k)) && (filter === "all" || (ratioOf(r) ?? -1) >= 80),
    );
    if (sort === "name") return [...list].sort((a, b) => labelOf(a).localeCompare(labelOf(b)));
    // 不限 / 未下发的排最后，不管升降序
    return [...list].sort((a, b) => {
      const ra = ratioOf(a);
      const rb = ratioOf(b);
      if (ra === null || rb === null) return ra === rb ? 0 : ra === null ? 1 : -1;
      return sort === "desc" ? rb - ra : ra - rb;
    });
  }, [rows, query, filter, sort, accounts]);

  const nearCount = rows.filter((r) => (ratioOf(r) ?? -1) >= 80).length;
  const customCount = rows.filter((r) => !r.node_missing && r.token_quota_5h != null).length;
  const usedTotal = rows.reduce((sum, r) => sum + (r.node_missing ? 0 : r.token_quota_used || 0), 0);
  const selectable = shown.filter((r) => !r.node_missing);
  const pickedRows = rows.filter((r) => picked.has(r.user_id));
  // 勾选被一个个取消到 0 时，批量浮层和里面的数字一起收掉
  useEffect(() => {
    if (!pickedRows.length) {
      setBulkOpen(false);
      setBulkM("");
    }
  }, [pickedRows.length]);
  const allPicked = selectable.length > 0 && selectable.every((r) => picked.has(r.user_id));

  const saveDefault = async (text: string) => {
    if (!token) return;
    if (text === "" || !Number.isFinite(Number(text)) || Number(text) < 0) throw new Error("默认上限请输入大于等于 0 的数字（百万 Token），0 为不限");
    const result = await saveSettings(token, { token_quota_5h: toTokens(text) }, "默认 Token 额度已保存");
    if (!result) throw new Error("默认额度没保存成功，已还原");
    setSettings(result);
    await load();
  };

  /** 逐个账号写；全部成功才算成功，失败的收集起来一条 toast 报；成功的带撤销。 */
  const apply = async (targets: TokenQuotaRow[], value: number | null, text: string) => {
    if (!token || !targets.length) return;
    setBusy(true);
    const failures: string[] = [];
    const done: TokenQuotaRow[] = [];
    for (const row of targets) {
      try {
        await setOperatorNodeTokenQuota(token, row.user_id, value);
        done.push(row);
      } catch (e) {
        failures.push(`${labelOf(row)}（${errorMessage(e)}）`);
      }
    }
    await load();
    setBusy(false);
    if (done.length) {
      toast(`${text}（${done.length} 个账号）`, {
        undo: () => {
          void (async () => {
            for (const row of done) await setOperatorNodeTokenQuota(token, row.user_id, row.token_quota_5h ?? null).catch((e) => notifyErr(`${labelOf(row)} 撤销失败：${errorMessage(e)}`));
            await load();
          })();
        },
      });
    }
    if (failures.length) notifyErr(`${failures.length} 个账号没改成：${failures.join("；")}`);
  };

  const saveOne = async (row: TokenQuotaRow, value: number | null) => {
    if (!token) return;
    try {
      await setOperatorNodeTokenQuota(token, row.user_id, value);
    } catch (e) {
      throw new Error(`未能保存「${labelOf(row)}」的额度。${errorMessage(e)}`);
    }
    await load();
    toast(value === null ? `${labelOf(row)} 已恢复跟随默认` : value === 0 ? `${labelOf(row)} 已设为不限` : `${labelOf(row)} 上限已设为 ${tokens(value)}`, {
      undo: () => void setOperatorNodeTokenQuota(token, row.user_id, row.token_quota_5h ?? null).then(load).catch((e) => notifyErr(`撤销失败：${errorMessage(e)}`)),
    });
  };

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const bulkValid = bulkM.trim() !== "" && Number(bulkM) > 0;
  const clearPicked = () => {
    setPicked(new Set());
    setBulkOpen(false);
    setBulkM("");
  };
  const reset = useQuotaReset(token, async () => {
    clearPicked();
    await load();
    if (resetsOpen) await loadResets();
  });
  const resetTargets = (list: TokenQuotaRow[]) => reset.ask(list.map((r) => ({ user_id: r.user_id, label: labelOf(r) })));

  return (
    <>
      <PageHeader
        title="额度"
        count={rows.length || undefined}
        busy={loading}
        actions={
          <>
            <button type="button" className="secondary" onClick={() => setResetsOpen(true)}>重置记录</button>
            <button type="button" className="secondary" disabled={loading || busy} onClick={() => void load()}><IconRefresh />刷新</button>
          </>
        }
      />
      <PageBody>
        {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
        {data?.errors?.map((item) => (
          <ErrorBar key={item.node_id} onRetry={() => void load()}>节点 {item.node_name || item.node_id} 读取失败：{item.error}</ErrorBar>
        ))}

        <Stats>
          <Stat icon={<IconUsers />} label="账号" value={rows.length} sub={`本档合计已用 ${tokens(usedTotal)} Token`} />
          <Stat icon={<IconUsage />} tone={nearCount ? "warn" : undefined} label="接近上限" value={nearCount} sub="本档已用 ≥ 80%" onClick={nearCount ? () => setFilter("near") : undefined} />
          <Stat icon={<IconSettings />} label="单独设置" value={customCount} sub={`其余 ${Math.max(0, rows.length - customCount)} 个跟随默认`} />
          <Stat
            icon={<IconGauge />}
            label="默认上限"
            value={
              <InlineText
                value={savedDefaultM}
                disabled={settings === null || busy}
                placeholder="百万 Token"
                display={savedDefaultM === "0" ? "不限" : savedDefaultM}
                onSave={saveDefault}
              />
            }
            unit={savedDefaultM === "0" ? undefined : "M / 档"}
            sub="0 为不限"
          />
        </Stats>

        {settings?.token_quota && <QuotaSchedule token={token} quota={settings.token_quota} onSaved={async (next) => { setSettings(next); await load(); }} />}

        {data && (
          <div className="quota-insight">
            <ResetLine rows={rows} nameOf={labelOf} />
            <Section title="额度水位">
              <QuotaLevels rows={rows} />
            </Section>
          </div>
        )}

        <Section title="账号用量" plain>
          <Toolbar end={<span className="toolbar-count">{shown.length === rows.length ? `共 ${rows.length} 个` : `筛出 ${shown.length} / ${rows.length}`}</span>}>
              <Segmented
                options={[
                  { value: "all", label: `全部 ${rows.length}` },
                  { value: "near", label: `接近上限 ≥80% · ${nearCount}` },
                ]}
                value={filter}
                onChange={setFilter}
              />
              <label className="input">
                <IconSearch />
                <input aria-label="搜索账号" placeholder="搜索账号" value={query} onChange={(event) => setQuery(event.target.value)} />
              </label>
              <select aria-label="排序" value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
                <option value="desc">占用从高到低</option>
                <option value="asc">占用从低到高</option>
                <option value="name">按账号名</option>
              </select>
          </Toolbar>
          <div className="ltable">
          <table className="mp-t">
            <thead>
              <tr>
                <th className="w-3">
                  <input
                    type="checkbox"
                    aria-label="全选"
                    checked={allPicked}
                    disabled={!selectable.length}
                    onChange={(event) => setPicked(event.target.checked ? new Set(selectable.map((r) => r.user_id)) : new Set())}
                  />
                </th>
                <th>账号</th>
                <th>本档用量</th>
                <th>本档重置</th>
                <th>上限</th>
                <th>来源</th>
                <th className="w-3">操作</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => {
                const ratio = ratioOf(row);
                return (
                  <tr key={row.user_id}>
                    <td>
                      <input type="checkbox" aria-label={`选择 ${labelOf(row)}`} disabled={row.node_missing} checked={picked.has(row.user_id)} onChange={() => toggle(row.user_id)} />
                    </td>
                    <td>
                      <Link className="link" to={`/operators/${encodeURIComponent(row.user_id)}`}><AccountLabel op={accounts.get(row.user_id)} fallback={row.username} /></Link>
                      {row.lifecycle && row.lifecycle !== "active" && <span className="tag">{row.lifecycle === "archived" ? "已归档" : "已停用"}</span>}
                    </td>
                    <td>
                      {row.node_missing ? (
                        <span className="muted">-</span>
                      ) : ratio == null ? (
                        tokens(row.token_quota_used)
                      ) : (
                        <span className="mp-used"><Meter value={ratio} fill warnAt={79} badAt={99} /><span>{tokens(row.token_quota_used)}</span></span>
                      )}
                    </td>
                    <td className="sub">
                      {row.node_missing ? "" : resetText(row.token_quota_resets_at ?? null) || "—"}
                    </td>
                    <td>
                      {row.node_missing ? (
                        <span className="muted">未下发到节点</span>
                      ) : (
                        <InlineText
                          value={row.token_quota_5h != null ? String(row.token_quota_5h / 1e6) : ""}
                          placeholder="空=跟随默认，0=不限"
                          disabled={busy}
                          display={row.token_quota_limit ? tokens(row.token_quota_limit) : "不限"}
                          onSave={(v) => saveOne(row, parseLimit(v))}
                        />
                      )}
                    </td>
                    <td className="sub">
                      {row.node_missing ? "" : <span className={`tag${row.token_quota_5h != null ? " info" : ""}`}>{sourceOf(row)}</span>}
                      {!row.node_missing && row.token_quota_5h != null && (
                        <button type="button" className="quiet sm quota-reset" disabled={busy} onClick={() => void saveOne(row, null).catch((e) => notifyErr(errorMessage(e)))}>恢复默认</button>
                      )}
                    </td>
                    <td>
                      {!row.node_missing && row.token_quota_used > 0 && (
                        <button type="button" className="quiet sm" disabled={busy || reset.busy} onClick={() => resetTargets([row])}>重置用量</button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {!shown.length && <tr><td colSpan={7}><EmptyState loading={data === null && !error}>{rows.length ? "没有符合条件的账号" : "还没有账号"}</EmptyState></td></tr>}
            </tbody>
          </table>
          </div>
        </Section>

        {reset.dialog}
        {resetsOpen && (
          <Drawer title="重置记录" sub={<span className="muted">最近 200 次重置</span>} onClose={() => setResetsOpen(false)}>
            <QuotaResetList resets={resets} error={resetsError} />
          </Drawer>
        )}

        {pickedRows.length > 0 && (
          <div className="quota-bulk" role="region" aria-label="批量操作">
            {bulkOpen && (
              <div className="quota-bulk-pop">
                <input
                  autoFocus
                  type="number"
                  min="0.1"
                  step="0.1"
                  placeholder="百万 Token"
                  aria-label="批量上限（百万 Token）"
                  value={bulkM}
                  onChange={(event) => setBulkM(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && bulkValid && !busy) void apply(pickedRows, toTokens(bulkM), `上限已设为 ${bulkM}M`).then(clearPicked);
                    if (event.key === "Escape") setBulkOpen(false);
                  }}
                />
                <span className="unit">M / 档</span>
                <button type="button" disabled={busy || !bulkValid} onClick={() => void apply(pickedRows, toTokens(bulkM), `上限已设为 ${bulkM}M`).then(clearPicked)}>设置</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => void apply(pickedRows, 0, "已设为不限").then(clearPicked)}>设为不限</button>
              </div>
            )}
            <span className="quota-bulk-n">已选 {pickedRows.length} 个</span>
            <button type="button" className="secondary" aria-expanded={bulkOpen} disabled={busy} onClick={() => setBulkOpen((open) => !open)}>设上限…</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void apply(pickedRows, null, "已恢复跟随默认").then(clearPicked)}>恢复默认</button>
            <button type="button" className="secondary" disabled={busy || reset.busy} onClick={() => resetTargets(pickedRows)}>重置用量</button>
            <button type="button" className="quiet" onClick={clearPicked}>取消选择</button>
          </div>
        )}
      </PageBody>
    </>
  );
}
