// 模型目录：Claude / Codex 两个引擎对等，各自一份目录与覆盖。列表页 + 右侧详情抽屉：`?engine=` 当前引擎，`?model=<id>` 表示抽屉里打开的模型。
// 控制面在后台刷新目录，目录变化后由管理端订阅重读。
import { useAdminEvents, waitForAdminState } from "../adminEvents";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  clearGlobalEffortProbe,
  deleteGlobalModelOverride,
  getGlobalControlSettings,
  listNodes,
  MODEL_EFFORT_LABELS,
  MODEL_ENGINE_LABELS,
  MODEL_ENGINES,
  probeGlobalModelEfforts,
  refreshGlobalCodexModelCatalog,
  refreshGlobalModelCatalog,
  setGlobalModelOneshot,
  setGlobalModelOverride,
  testGlobalModelConnection,
  type ControlSettings,
  type GlobalModelOverride,
  type ModelEngine,
 rpc,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { CardGrid, EmptyState, ErrorBar, MoreMenu, PageBody, PageHeader, RelTime, Segmented, StatusDot, Toolbar, usePersistedState } from "../components/ui";
import { IconPlus, IconRefresh, IconSearch } from "../icons";
import { enumLabel } from "../labels";
import { addDaysISO, fmt, fmtCost, todayISO } from "./insights/format";
import Drawer from "./models/Drawer";
import ModelDetail, { modelView, type ModelTestView } from "./models/ModelDetail";
import ModelFormModal, { type ModelDraft } from "./models/ModelFormModal";
import {
  displayContextWindow,
  effortSourceBadge,
  engineCatalogMeta,
  engineCatalogView,
  engineOverrides,
  errorMessage,
  notifyErr,
  notifyOk,
  testFailure,
  useControlSettings,
} from "./models/common";

const perEngine = <T,>(v: T): Record<ModelEngine, T> => ({ claude: v, codex: v });
const CATALOG_SETTLE_TIMEOUT_MS = 130_000;
const REFRESH_RPC = { claude: refreshGlobalModelCatalog, codex: refreshGlobalCodexModelCatalog };
const CATALOG_KEYS = {
  claude: { catalog: "catalog", meta: "catalog_meta" },
  codex: { catalog: "codex_catalog", meta: "codex_catalog_meta" },
} as const;

/** 上下文窗口写成 200K / 1M。 */
const fmtWindow = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

export default function ModelsPage() {
  const { token } = useAuth();
  const { settings, setSettings, loadError, loading, reload } = useControlSettings(token);
  const [params, setParams] = useSearchParams();
  const [savedEngine, saveEngine] = usePersistedState<ModelEngine>("models-engine", "claude");
  const paramEngine = params.get("engine") as ModelEngine | null;
  const engine: ModelEngine = paramEngine && MODEL_ENGINES.includes(paramEngine) ? paramEngine : MODEL_ENGINES.includes(savedEngine) ? savedEngine : "claude";
  const selectedId = params.get("model");
  // 从列表打开压一条历史（后退能关抽屉）；抽屉已开时换模型 / 关闭都原地替换
  const location = useLocation();
  const navigate = useNavigate();
  const openModel = (id: string) => setParams({ engine, model: id }, { replace: selectedId !== null, state: selectedId !== null ? location.state : { drawerPushed: true } });
  // 从列表压进来的就退回那一条历史，避免关掉后要后退两次；直接打开的链接原地替换
  const closeDrawer = () => ((location.state as { drawerPushed?: boolean } | null)?.drawerPushed ? navigate(-1) : setParams({ engine }, { replace: true }));
  const switchEngine = (e: ModelEngine) => {
    saveEngine(e);
    setFilter("");
    setHighlightId(null);
    setParams({ engine: e });
  };
  const label = MODEL_ENGINE_LABELS[engine];

  const [nodeNames, setNodeNames] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState("");
  const [layout, setLayout] = usePersistedState<"cards" | "table">("models:view", "cards");
  const [highlightId, setHighlightId] = useState<string | null>(null);
  // 近 7 天各模型的用量（按引擎分桶）：看目录里哪些真在用、哪些没人用
  const [usage, setUsage] = useState<Record<string, { tokens: number; cost: number; turns: number }> | null>(null);
  const [useFilter, setUseFilter] = useState<"" | "used" | "unused">("");
  useEffect(() => {
    if (!token) return;
    const end = todayISO();
    rpc<{ models?: { engine: string; model: string; total_tokens: number; total_cost_usd?: number; turns?: number }[] }>(token, "admin_usage_overview", { days: 7, start_date: addDaysISO(end, -6), end_date: end })
      .then((r) => {
        const out: Record<string, { tokens: number; cost: number; turns: number }> = {};
        for (const m of r.models || []) {
          const k = `${m.engine}:${m.model}`;
          const cur = out[k] || { tokens: 0, cost: 0, turns: 0 };
          cur.tokens += m.total_tokens || 0;
          cur.cost += m.total_cost_usd || 0;
          cur.turns += m.turns || 0;
          out[k] = cur;
        }
        setUsage(out);
      })
      .catch(() => setUsage({}));
  }, [token]);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(perEngine(false));
  const [refreshError, setRefreshError] = useState(perEngine(""));
  const [probing, setProbing] = useState(false);
  const [confirmProbe, setConfirmProbe] = useState(false);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, ModelTestView>>({});
  const [draft, setDraft] = useState<ModelDraft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const testLock = useRef(false);

  useEffect(() => {
    if (!token) return;
    void listNodes(token)
      .then((nodes) => setNodeNames(Object.fromEntries(nodes.map((node) => [node.id, node.name]))))
      .catch(() => undefined);
  }, [token]);

  const view = engineCatalogView(settings, engine);
  const { authMode, catalog, meta, hasCatalog, mismatch, pending, models } = view;
  const overrides = engineOverrides(settings, engine);
  const isSubscription = authMode === "claude_subscription"; // 订阅模式档位来自官方目录自报，探测打的是网关，无意义
  const canEdit = authMode === "gateway"; // 覆盖能不能编辑按该引擎自己的模式判
  const needsRefresh = mismatch || (settings !== null && !hasCatalog && !pending);

  useAdminEvents(token, (topic) => topic === "model-catalog" || topic === "settings", () => {
    if (token) void getGlobalControlSettings(token, false).then(setSettings).catch(() => {});
  });

  const useOf = (id: string) => usage?.[`${engine}:${id}`];
  const engineTotal = models.reduce((a, m) => a + (useOf(m.id)?.tokens || 0), 0);
  const unused = usage ? models.filter((m) => !useOf(m.id)?.tokens) : [];
  const topModel = [...models].sort((a, b) => (useOf(b.id)?.tokens || 0) - (useOf(a.id)?.tokens || 0))[0];
  const visible = useMemo(() => {
    const k = filter.trim().toLowerCase();
    return models.filter((m) => {
      if (useFilter && usage && (useFilter === "unused") !== !usage[`${engine}:${m.id}`]?.tokens) return false;
      return !k || `${m.id} ${m.display_name || ""} ${m.name || ""} ${overrides[m.id]?.display_name || ""}`.toLowerCase().includes(k);
    });
  }, [models, filter, overrides, useFilter, usage, engine]);
  const selected = selectedId ? models.find((m) => m.id === selectedId) : undefined;

  const refreshCatalog = async () => {
    const target = engine;
    if (!token || refreshing[target]) return;
    const name = target === "codex" ? "Codex 模型目录" : "Claude 模型目录";
    setRefreshing((cur) => ({ ...cur, [target]: true }));
    setRefreshError((cur) => ({ ...cur, [target]: "" }));
    try {
      await REFRESH_RPC[target](token);
      const last = await waitForAdminState(
        token, (topic, id) => topic === "model-catalog" && id === target,
        () => getGlobalControlSettings(token, false),
        (settings) => !engineCatalogMeta(settings, target).loading,
        CATALOG_SETTLE_TIMEOUT_MS,
      );
      const keys = CATALOG_KEYS[target];
      setSettings((current) => ({ ...(current || last), [keys.catalog]: last[keys.catalog], [keys.meta]: last[keys.meta] }));
      const m = last[keys.meta];
      if (m?.loading) throw new Error("等待模型目录刷新超时");
      if (m?.last_error) {
        setRefreshError((cur) => ({ ...cur, [target]: `刷新失败：${m.last_error}` }));
        notifyErr(`${name}刷新失败：${m.last_error}`);
      } else notifyOk(`${name}已刷新`);
    } catch (error) {
      setRefreshError((cur) => ({ ...cur, [target]: `刷新失败：${errorMessage(error)}` }));
      notifyErr(`刷新失败：${errorMessage(error)}`);
    } finally {
      setRefreshing((cur) => ({ ...cur, [target]: false }));
    }
  };

  const testModel = async (id: string) => {
    if (!token || testLock.current) return;
    testLock.current = true;
    const key = `${engine}:${id}`;
    setTestingKey(key);
    try {
      const r = await testGlobalModelConnection(token, engine, id);
      setTests((cur) => ({ ...cur, [key]: { ok: r.ok, latencyMs: r.latency_ms, message: r.ok ? "连接成功" : testFailure(r.code, r.status, r.detail) } }));
    } catch (error) {
      setTests((cur) => ({ ...cur, [key]: { ok: false, message: testFailure(undefined, undefined, errorMessage(error)) } }));
    } finally {
      testLock.current = false;
      setTestingKey(null);
    }
  };

  // 探当前引擎目录里全部模型的档位真值：真打上游，靠 probing 锁防连点。
  const probeEfforts = async () => {
    if (!token || probing) return;
    setConfirmProbe(false);
    setProbing(true);
    try {
      const result = await probeGlobalModelEfforts(token, engine);
      setSettings(result);
      const probed = result.effort_probe?.probed ?? 0;
      const failed = result.effort_probe?.failed ?? 0;
      notifyOk(failed ? `${label} 已探 ${probed} 个模型，${failed} 个探不出（保留原值）` : `${label} 已探 ${probed} 个模型的真实推理档位`);
    } catch (error) {
      notifyErr(`档位探测失败：admin_global_effort_probe · ${errorMessage(error)}`);
    } finally {
      setProbing(false);
    }
  };

  const clearProbe = async () => {
    if (!token || probing) return;
    setProbing(true);
    try {
      setSettings(await clearGlobalEffortProbe(token, engine));
      notifyOk(`${label} 的档位探测结果已清除`);
    } catch (error) {
      notifyErr(`清除档位探测失败：admin_global_effort_probe_clear · ${errorMessage(error)}`);
    } finally {
      setProbing(false);
    }
  };

  const mutate = async (run: (t: string) => Promise<ControlSettings>, ok: string, fail: string, after?: () => void) => {
    if (!token) return;
    setBusy(true);
    try {
      setSettings(await run(token));
      notifyOk(ok);
      after?.();
    } catch (error) {
      notifyErr(`${fail} · ${errorMessage(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const openAdd = () => setDraft({ id: "", editing: false, displayName: "", contextWindow: "", manual: true, efforts: [] });
  const openEdit = (id: string) => {
    const model = models.find((m) => m.id === id);
    if (!model) return;
    const ov = overrides[id];
    const raw = ov?.context_window || model.context_window || "";
    setDraft({
      id,
      editing: true,
      displayName: ov?.display_name || model.display_name || "",
      contextWindow: String(displayContextWindow(id, Number(raw)) || raw || ""),
      manual: Boolean(ov?.manual),
      efforts: ov?.efforts || [],
    });
  };
  const saveOverride = (id: string, override: GlobalModelOverride) =>
    mutate(
      (t) => setGlobalModelOverride(t, engine, id, override),
      `模型 ${id} 在 ${label} 下的配置已保存`,
      "模型覆盖保存失败：admin_global_model_override_set",
      () => {
        setDraft(null);
        openModel(id);
      },
    );
  const toggleOneshot = (id: string, on: boolean) =>
    mutate(
      (t) => setGlobalModelOneshot(t, engine, id, on),
      on ? `辅助模型已设为 ${id}（${label}）` : `已取消 ${id} 的辅助模型标记`,
      "辅助模型设置失败：admin_global_model_override_set",
    );
  const deleteOverride = (id: string) => {
    setConfirmDelete(null);
    return mutate(
      (t) => deleteGlobalModelOverride(t, engine, id),
      `模型 ${id} 在 ${label} 下的覆盖已删除`,
      "模型覆盖删除失败：admin_global_model_override_delete",
    );
  };

  // 列表里 ↑ ↓ 移动高亮、Enter 打开高亮行（焦点在搜索框或行上时生效）
  const tableRef = useRef<HTMLDivElement>(null);
  const onListKey = (event: React.KeyboardEvent) => {
    const tag = (event.target as HTMLElement).tagName;
    if (tag !== "INPUT" && tag !== "TR") return;
    if (event.key === "Enter") {
      if (highlightId && visible.some((m) => m.id === highlightId)) openModel(highlightId);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const i = visible.findIndex((m) => m.id === highlightId);
    const next = visible[Math.max(0, Math.min(visible.length - 1, i < 0 ? 0 : i + (event.key === "ArrowDown" ? 1 : -1)))];
    if (!next) return;
    event.preventDefault();
    setHighlightId(next.id);
    tableRef.current?.querySelector(`[data-id="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" });
  };

  const err = refreshError[engine];
  // 页头副信息只留一行：来源 · 获取时间；异常状态由下方横幅 / 错误条说明，不在这里重复
  const desc = pending ? (
    <StatusDot tone="warn">正在获取 {label} 模型目录</StatusDot>
  ) : hasCatalog && !mismatch ? (
    <>
      {meta.stale && "上一次成功的目录 · "}
      {catalog?.source ? enumLabel(catalog.source) : "-"}
      {meta.fetched_at && <> · 获取于 <RelTime value={meta.fetched_at} /></>}
    </>
  ) : undefined;

  const banners = (
    <>
      {loadError && <ErrorBar onRetry={() => void reload()}>{loadError}</ErrorBar>}
      {err && <ErrorBar onRetry={() => void refreshCatalog()}>{err}</ErrorBar>}
      {!err && meta.last_error && !pending && <ErrorBar onRetry={() => void refreshCatalog()}>最近一次刷新失败：{meta.last_error}</ErrorBar>}
      {needsRefresh && !pending && !err && !meta.last_error && settings && (
        <div className="mp-banner">
          <StatusDot tone="warn">{mismatch ? "目录与当前认证模式不一致，等节点应用新配置后再刷新。" : "还没有目录。"}</StatusDot>
          <button type="button" className="secondary sm" disabled={refreshing[engine]} onClick={() => void refreshCatalog()}>刷新目录</button>
        </div>
      )}
    </>
  );
  const catalogNode = meta.node_id ? nodeNames[meta.node_id] || meta.node_id : undefined;
  const efforts = (m: (typeof visible)[number]) =>
    m.efforts?.length ? (
      <span className="efforts">
        {m.efforts.map((effort) => (
          <span key={effort} className={effort === m.default_effort ? "on" : undefined} title={effort === m.default_effort ? "默认档" : undefined}>{MODEL_EFFORT_LABELS[effort] || effort}</span>
        ))}
      </span>
    ) : "-";
  const testCell = (id: string) => {
    const test = tests[`${engine}:${id}`];
    return testingKey === `${engine}:${id}` ? (
      <span className="badge warn">测试中</span>
    ) : test ? (
      <span className={`badge ${test.ok ? "ok" : "danger"}`} title={test.message}>
        {test.ok ? "成功" : "失败"}{test.latencyMs !== undefined && ` · ${test.latencyMs} ms`}
      </span>
    ) : (
      <span className="tag">未测试</span>
    );
  };

  return (
    <>
      <PageHeader
        title="模型目录"
        count={hasCatalog ? models.length : undefined}
        desc={desc}
        busy={loading}
        actions={
          <>
            <Segmented options={MODEL_ENGINES.map((e) => ({ value: e, label: MODEL_ENGINE_LABELS[e] }))} value={engine} onChange={switchEngine} />
            <button
              type="button"
              className="secondary"
              disabled={probing || isSubscription || !hasCatalog}
              title={isSubscription ? "订阅模式的档位来自官方目录，无需探测" : "对目录里每个模型真打一次上游，会产生少量 Token 消耗"}
              onClick={() => setConfirmProbe(true)}
            >
              {probing ? "探测中…" : "探测档位"}
            </button>
            <button type="button" className="secondary" disabled={refreshing[engine]} onClick={() => void refreshCatalog()}>
              <IconRefresh />{refreshing[engine] ? "刷新中…" : "刷新目录"}
            </button>
            {!isSubscription && (
              <MoreMenu items={[{ key: "clear-probe", label: "清除探测结果", disabled: probing || !hasCatalog, onClick: clearProbe }]} />
            )}
          </>
        }
      />
      <PageBody>
        {banners}
        <div onKeyDown={onListKey} className="mp-list-wrap">
          <Toolbar end={<>
            <span className="toolbar-count">共 {visible.length} 个</span>
            <Segmented value={layout} onChange={setLayout} options={[{ value: "cards", label: "卡片" }, { value: "table", label: "表格" }]} />
          </>}>
            <label className="input">
              <IconSearch />
              <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="搜索模型 id / 显示名" aria-label="搜索模型" />
            </label>
            <button type="button" className="secondary" disabled={!canEdit} title={canEdit ? undefined : "订阅认证下模型配置以官方目录为准，不能手工添加"} onClick={openAdd}>
              <IconPlus />添加 / 覆盖
            </button>
          </Toolbar>
          {usage && models.length > 0 && (
            <div className="mp-usage-sum">
              <span>
                近 7 天，{label} 目录 {models.length} 个模型里用到了 <b>{models.length - unused.length}</b> 个
                {topModel && engineTotal > 0 && <>；最常用 <b>{modelView(topModel, overrides[topModel.id], canEdit).name}</b>，占 {Math.round(((useOf(topModel.id)?.tokens || 0) / engineTotal) * 100)}%</>}
              </span>
              <span className="sp" />
              <Segmented
                value={useFilter}
                onChange={setUseFilter}
                options={[{ value: "", label: "全部" }, { value: "used", label: `在用 ${models.length - unused.length}` }, { value: "unused", label: `没人用 ${unused.length}` }]}
              />
            </div>
          )}
          {visible.length === 0 ? (
            <EmptyState loading={settings === null}>
              {mismatch ? "目录与当前认证模式不一致，请刷新" : pending ? "正在获取目录…" : models.length ? "没有匹配的模型" : "目录为空"}
            </EmptyState>
          ) : layout === "cards" ? (
            <div ref={tableRef}>
              <CardGrid min={420}>
                {visible.map((m) => {
                  const v = modelView(m, overrides[m.id], canEdit);
                  return (
                    <button type="button" key={m.id} data-id={m.id} className={`ent mp-card${m.id === (selectedId ?? highlightId) ? " on" : ""}`} onClick={() => { setHighlightId(m.id); openModel(m.id); }}>
                      <div className="ent-head">
                        <span className={`ava mp-ava ${engine}`}>{MODEL_ENGINE_LABELS[engine].slice(0, 1)}</span>
                        <span className="ent-title">
                          <b>{v.oneshot && <span className="mp-star" title="辅助模型">★</span>}{v.name}</b>
                          <small className="mono">{m.id}</small>
                        </span>
                        {(v.manual || v.overridden) && <span className="tag" title={v.manual ? "管理员手工加进目录的模型" : "显示名、上下文或档位被管理员改过"}>{v.manual ? "手工添加" : "已覆盖"}</span>}
                      </div>
                      <dl className="ent-kv">
                        <div><dt>上下文</dt><dd>{v.window ? fmtWindow(v.window) : "-"}</dd></div>
                        <div><dt>档位来源</dt><dd className="mp-small">{effortSourceBadge(m.effort_source)}</dd></div>
                        <div><dt>目录来源</dt><dd className="mp-small">{v.overridden ? "手动配置" : catalog?.source ? enumLabel(catalog.source) : "-"}</dd></div>
                      </dl>
                      <div className="mp-efforts">{efforts(m)}</div>
                      {usage && (() => {
                        const u = useOf(m.id);
                        const share = u && engineTotal ? (u.tokens / engineTotal) * 100 : 0;
                        return u?.tokens ? (
                          <div className="mp-use">
                            <span className="mp-use-top"><span>近 7 天用量</span><b>{Math.round(share)}%</b></span>
                            <span className="mp-use-track"><i style={{ width: `${Math.max(2, share)}%` }} /></span>
                            <span className="mp-use-sub"><span>{fmt(u.tokens)} Token · {u.turns} 轮</span><span>{fmtCost(u.cost)}</span></span>
                          </div>
                        ) : (
                          <div className="mp-use idle"><span className="mp-use-top"><span>近 7 天没人用</span></span></div>
                        );
                      })()}
                      <div className="ent-foot">
                        <span>连接测试</span>
                        {testCell(m.id)}
                        <span className="sp" />
                        <span className="mp-go">配置与测试 →</span>
                      </div>
                    </button>
                  );
                })}
              </CardGrid>
            </div>
          ) : (
            <div className="ltable" ref={tableRef}>
              <table>
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>上下文窗口</th>
                    <th>推理档位</th>
                    <th>档位来源</th>
                    <th>目录来源</th>
                    <th>覆盖</th>
                    <th>连接状态</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((m) => {
                    const v = modelView(m, overrides[m.id], canEdit);
                    return (
                      <tr key={m.id} data-id={m.id} tabIndex={0} className={`clickable${m.id === (selectedId ?? highlightId) ? " on" : ""}`} onClick={() => { setHighlightId(m.id); openModel(m.id); }}>
                        <td>
                          <div className="cell-main"><b>{v.oneshot && <span className="mp-star" title="辅助模型">★</span>}{v.name}</b></div>
                          <div className="cell-sub mono">{m.id}</div>
                        </td>
                        <td>{v.window?.toLocaleString() || "-"}</td>
                        <td>{efforts(m)}</td>
                        <td>{effortSourceBadge(m.effort_source)}</td>
                        <td>{v.overridden ? "手动配置" : catalog?.source ? enumLabel(catalog.source) : "-"}</td>
                        <td>{v.manual ? "手工添加" : v.overridden ? "已覆盖" : "—"}</td>
                        <td>{testCell(m.id)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </PageBody>

      {selectedId &&
        (selected ? (
          <ModelDetail
            usage={!usage ? null : { tokens: useOf(selected.id)?.tokens || 0, cost: useOf(selected.id)?.cost || 0, turns: useOf(selected.id)?.turns || 0, share: engineTotal ? ((useOf(selected.id)?.tokens || 0) / engineTotal) * 100 : 0 }}
            model={selected}
            override={overrides[selected.id]}
            canEdit={canEdit}
            catalogSource={catalog?.source}
            catalogNode={catalogNode}
            busy={busy}
            testing={testingKey === `${engine}:${selected.id}`}
            anyTesting={testingKey !== null}
            test={tests[`${engine}:${selected.id}`]}
            onTest={() => void testModel(selected.id)}
            onToggleOneshot={() => void toggleOneshot(selected.id, !overrides[selected.id]?.oneshot)}
            onEdit={() => openEdit(selected.id)}
            onDelete={() => setConfirmDelete(selected.id)}
            onClose={closeDrawer}
          />
        ) : (
          <Drawer title="模型详情" sub={<span className="mono">{selectedId}</span>} onClose={closeDrawer}>
            <EmptyState loading={settings === null}>{pending ? "正在获取目录…" : `没有找到模型 ${selectedId}。`}</EmptyState>
          </Drawer>
        ))}

      {draft && <ModelFormModal key={`${engine}:${draft.id}:${draft.editing}`} engine={engine} draft={draft} busy={busy} onSave={(id, o) => void saveOverride(id, o)} onClose={() => setDraft(null)} />}
      <ConfirmDialog
        open={confirmDelete !== null}
        title={`删除模型 ${confirmDelete || ""} 的手动配置？`}
        body={<p className="muted">显示名、上下文窗口、自定义档位等手动配置会被清掉，回到上游目录的值。</p>}
        confirmLabel="删除覆盖"
        danger
        busy={busy}
        onConfirm={() => confirmDelete && void deleteOverride(confirmDelete)}
        onCancel={() => setConfirmDelete(null)}
      />
      <ConfirmDialog
        open={confirmProbe}
        title={`探测 ${label} 的推理档位？`}
        body={<p className="muted">会对 {label} 目录里的每个模型真实请求一次上游，产生少量 Token 消耗；探不出的模型保留原值。</p>}
        confirmLabel="开始探测"
        onConfirm={() => void probeEfforts()}
        onCancel={() => setConfirmProbe(false)}
      />
    </>
  );
}
