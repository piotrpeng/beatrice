import { useCallback, useEffect, useRef, useState } from "react";
import {
  clearNodeClaudeAuth, clearNodeCodexAuth, getNodeClaudeUsage, getNodeCodexUsage, getNodePlatformSettings, refreshNodeModelCatalog,
  syncNodeClaudeAuth, syncNodeCodexAuth, testNodeModelConnection, verifyNodeClaudeAuth, verifyNodeCodexAuth,
  type AdminData, type CodexUsage,
} from "../../api";
import { useAuth } from "../../auth";
import ConfirmDialog from "../../components/ConfirmDialog";
import { number, obj, pick, time } from "../../components/nodeResources";
import { EmptyState, ErrorBar, Meter, MoreMenu, Prop, PropGroup, Section, Segmented, StatusDot, toast } from "../../components/ui";
import { enumLabel } from "../../labels";
import { message, type Versions } from "./shared";
import { Note } from "./widgets";

type EngineKey = "claude" | "codex";
const LABEL: Record<EngineKey, string> = { claude: "Claude Code", codex: "Codex" };
const USAGE_REASONS: Record<string, string> = {
  gateway: "节点当前是网关认证，没有订阅余量可看。",
  missing_credentials: "节点还没有同步 Claude 登录凭据。",
  unauthorized: "订阅凭据已失效，请重新同步节点 Claude 登录。",
  rate_limited: "上游用量端点限流，稍后再刷新。",
  empty: "上游没有返回可解析的用量窗口。",
};
const CODEX_USAGE_REASONS: Record<string, string> = {
  gateway_mode_no_subscription: "节点 Codex 当前是网关认证，没有订阅余量可看。",
  codex_usage_unavailable: "暂时读不到 Codex 订阅余量：节点还没同步 Codex 登录，或上游读取失败，稍后再刷新。",
};
/** 两个引擎的订阅凭据操作。Codex 验证结果 ok=false 时不抛错，这里转成报错。 */
const CREDENTIALS = {
  claude: { dir: "~/.claude", sync: syncNodeClaudeAuth, verify: verifyNodeClaudeAuth, clear: clearNodeClaudeAuth },
  codex: {
    dir: "~/.codex", sync: syncNodeCodexAuth, clear: clearNodeCodexAuth,
    verify: async (token: string, nodeId: string) => {
      const result = await verifyNodeCodexAuth(token, nodeId);
      if (!result.verify?.ok) throw new Error(`Codex 凭据验证失败：${result.verify?.detail || "未知原因"}`);
      return result;
    },
  },
} as const;

const rowsOf = (root: AdminData, path: string): AdminData[] => { const value = pick(root, path); return Array.isArray(value) ? value.map(obj) : []; };
function codexCredits(credits: AdminData | null | undefined): string {
  const c = obj(credits);
  if (c.unlimited === true) return "不限";
  if (c.has_credits === false) return "无";
  return c.balance != null ? String(c.balance) : "不可用";
}
function windowLabel(seconds: number | null | undefined, fallback: string): string {
  if (!seconds || seconds <= 0) return fallback;
  if (seconds % 86400 === 0) return `${seconds / 86400} 天窗口`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时窗口`;
  return `${seconds / 60} 分钟窗口`;
}

/** 一条用量窗口：剩余百分比条 + 重置时间（epoch 秒）。窗口数据缺失时不渲染。 */
function QuotaRow({ label, window: win, usedKey = "utilization", resetKey = "resetsAt" }: { label: string; window: AdminData | null | undefined; usedKey?: string; resetKey?: string }) {
  const used = number(pick(obj(win), usedKey));
  if (used === null) return null;
  const resets = number(pick(obj(win), resetKey));
  return <div className="nw-q">
    <span>{label}</span>
    <Meter remaining value={100 - used} label={`剩余 ${Number((100 - used).toFixed(1))}%`} />
    <span className="nw-q-r">{resets ? `重置于 ${time(resets * 1000)}` : ""}</span>
  </div>;
}

export default function EnginesTab({
  nodeId, installed, latest, reloadKey, onUpgrade,
}: {
  nodeId: string;
  installed: Versions[string] | undefined;
  latest: Record<string, string>;
  reloadKey: number;
  onUpgrade: (engine: EngineKey) => void;
}) {
  const { token } = useAuth();
  const [settings, setSettings] = useState<AdminData>({});
  const [settingsError, setSettingsError] = useState("");
  const [usage, setUsage] = useState<AdminData | null>(null);
  const [usageError, setUsageError] = useState("");
  const [usageLoading, setUsageLoading] = useState(false);
  const [codexUsage, setCodexUsage] = useState<CodexUsage | null>(null);
  const [codexUsageError, setCodexUsageError] = useState("");
  const [codexUsageLoading, setCodexUsageLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmClear, setConfirmClear] = useState<EngineKey | null>(null);
  const [catalogEngine, setCatalogEngine] = useState<EngineKey>("claude");

  const loadSettings = useCallback(async (refresh = false) => {
    if (!token) return;
    try { setSettings(await getNodePlatformSettings(token, nodeId, refresh)); setSettingsError(""); } catch (reason) { setSettingsError(`节点诊断数据不可用：${message(reason)}`); }
  }, [token, nodeId]);
  const loadUsage = useCallback(async (force = false) => {
    if (!token) return;
    setUsageLoading(true);
    try { setUsage(await getNodeClaudeUsage(token, nodeId, force)); setUsageError(""); } catch (reason) { setUsage(null); setUsageError(`订阅余量不可用：${message(reason)}`); } finally { setUsageLoading(false); }
  }, [token, nodeId]);
  const loadCodexUsage = useCallback(async (force = false) => {
    if (!token) return;
    setCodexUsageLoading(true);
    try { setCodexUsage(await getNodeCodexUsage(token, nodeId, force)); setCodexUsageError(""); } catch (reason) { setCodexUsage(null); setCodexUsageError(`订阅余量不可用：${message(reason)}`); } finally { setCodexUsageLoading(false); }
  }, [token, nodeId]);
  const previousReload = useRef(reloadKey);
  useEffect(() => {
    const force = previousReload.current !== reloadKey;
    previousReload.current = reloadKey;
    void loadSettings();
    void loadUsage(force);
    void loadCodexUsage(force);
  }, [loadSettings, loadUsage, loadCodexUsage, reloadKey]);

  const action = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setError("");
    try { await fn(); toast(ok); await loadSettings(true); } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };

  const engines = obj(pick(settings, "engines") || {});
  const stateOf = (key: EngineKey) => obj(pick(engines, key) || (key === "claude" ? pick(settings, "engine") : undefined) || {});
  const catalogOf = (key: EngineKey) => {
    const bucket = obj(pick(settings, key === "codex" ? "codex_catalog" : "catalog") || {});
    return { source: pick(bucket, "source"), count: number(pick(bucket, "model_count")), error: pick(bucket, "error"), models: rowsOf(bucket, "models") };
  };
  const tone = (key: EngineKey) => (Object.keys(stateOf(key)).length === 0 ? "off" : pick(stateOf(key), "ready") ? "ok" : "bad") as "ok" | "bad" | "off";

  const codexQuota = codexUsage?.available === true ? codexUsage : null;
  const refreshEngine = (key: EngineKey) => { void loadSettings(true); if (key === "claude") void loadUsage(true); else void loadCodexUsage(true); };

  /** 订阅余量：窗口条 + 重置时间；读不到时只写一句原因。 */
  const quota = (key: EngineKey) => {
    const data = key === "claude" ? usage : (codexUsage as AdminData | null);
    const err = key === "claude" ? usageError : codexUsageError;
    const loading = key === "claude" ? usageLoading : codexUsageLoading;
    const reasons = key === "claude" ? USAGE_REASONS : CODEX_USAGE_REASONS;
    const available = pick(obj(data), "available") === true;
    return <>
      <h3 className="sub-title">订阅余量</h3>
      {err ? <Note value={err} /> : !available ? <Note tone="bare" value={reasons[String(pick(obj(data), "reason") || "")] || (loading ? "读取中…" : "订阅余量不可用。")} /> : key === "claude" ? <div className="nw-quota">
        <QuotaRow label="5 小时窗口" window={pick(obj(usage), "fiveHour")} /><QuotaRow label="本周总额" window={pick(obj(usage), "sevenDay")} />
        {rowsOf(obj(usage), "scoped").map((row, index) => <QuotaRow key={index} label={`本周 · ${pick(row, "modelDisplayName") || "未知模型"}`} window={row} />)}
        {pick(obj(usage), "extraUsage.isEnabled") === true && <QuotaRow label="额外用量（usage credits）" window={obj(pick(obj(usage), "extraUsage"))} />}
        <span className="nw-sub">采集于 {time(pick(obj(usage), "updatedAt"))}</span>
      </div> : codexQuota && <div className="nw-quota">
        <span className="nw-sub">账号 {codexQuota.account} · 采集于 {time(codexQuota.collected_at * 1000)}</span>
        {codexQuota.stale && <Note value="刷新失败，当前显示上次成功查询的余量。" />}
        {codexQuota.rate_limit?.limit_reached && <Note tone="bad" value="已触达 Codex 订阅用量上限，等窗口重置后才能继续用。" />}
        <QuotaRow label={windowLabel(codexQuota.rate_limit?.primary_window?.limit_window_seconds, "主窗口")} window={codexQuota.rate_limit?.primary_window} usedKey="used_percent" resetKey="reset_at" />
        <QuotaRow label={windowLabel(codexQuota.rate_limit?.secondary_window?.limit_window_seconds, "次窗口")} window={codexQuota.rate_limit?.secondary_window} usedKey="used_percent" resetKey="reset_at" />
        <div className="nw-q"><span>额度（credits）</span><span className="nw-q-t">{codexCredits(codexQuota.credits)}</span></div>
      </div>}
    </>;
  };

  /** 账号池：池目录里挂了额外账号时才有。用户按账号分，号用满了节点自动把人挪走。 */
  const pool = (engine: EngineKey) => {
    const rows = rowsOf(stateOf(engine), "pool");
    if (!rows.length) return null;
    return <>
      <h3 className="sub-title">订阅账号池</h3>
      <div className="nw-tw"><table className="nw-table">
        <thead><tr><th>账号</th><th>登录</th><th className="r">5 小时用量</th><th>状态</th><th className="r">分到的用户</th></tr></thead>
        <tbody>{rows.map((row) => {
          const used = number(row.five_hour);
          const until = number(row.exhausted_until);
          return <tr key={String(row.account)}>
            <td className="main"><code>{String(row.account)}</code></td>
            <td>{row.configured === true ? "已登录" : "未登录"}</td>
            <td className="r">{used === null ? "未知" : `${used.toFixed(0)}%`}</td>
            <td>{row.configured !== true ? "不可用" : until ? <StatusDot tone="bad">用满，{time(until * 1000)} 重置</StatusDot> : <StatusDot tone="ok">可用</StatusDot>}</td>
            <td className="r">{number(row.operators) ?? 0}</td>
          </tr>;
        })}</tbody>
      </table></div>
    </>;
  };

  /** 一个引擎一列：名称 + 版本 + 可更新，紧凑字段行，一个主操作 + ⋯ 菜单里的其余操作。 */
  const engineCol = (engine: EngineKey) => {
    const state = stateOf(engine);
    const sub = obj(pick(state, "subscription"));
    const mode = pick(state, "mode");
    const cred = CREDENTIALS[engine];
    const label = LABEL[engine];
    const version = installed?.[engine] || "";
    const newest = latest[engine] || "";
    const stale = !!version && !!newest && version !== newest;
    const versionHint = stale ? `最新 ${newest}，更新时该引擎正在跑的任务会中断` : newest && version ? "已是最新" : undefined;
    const hostStore = pick(sub, "host_store.mounted") === true ? (pick(sub, "host_store.writable") === true ? "已挂载，可写" : "已挂载，不可写") : "未挂载";
    const verify = () => void action(() => cred.verify(token!, nodeId), `${label} 凭据验证通过`);
    const busyReason = busy ? "有操作正在进行" : undefined;
    return <Section key={engine} className="nw-eng" desc={stale ? versionHint : undefined} title={<>
      {label}
      <span className="nw-eng-ver" title={versionHint}><span className="mono">{version || "版本未知"}</span>{stale && <span className="nw-upd">可更新</span>}</span>
    </>} actions={<>
      {stale
        ? <button type="button" className="secondary sm" onClick={() => onUpgrade(engine)}>更新…</button>
        : <button type="button" className="secondary sm" disabled={busy} onClick={verify}>验证凭据</button>}
      <MoreMenu small label={`${label} 更多操作`} items={[
        { key: "sync", label: `从节点 ${label} 登录同步`, disabled: busy, reason: busyReason, onClick: () => void action(() => cred.sync(token!, nodeId), `已从节点 ${label} 登录同步凭据`) },
        ...(stale ? [{ key: "verify", label: "验证凭据", disabled: busy, reason: busyReason, onClick: verify }] : []),
        { key: "clear", label: "清除凭据", danger: true, divider: true, disabled: busy, reason: busyReason, onClick: () => setConfirmClear(engine) },
        { key: "refresh", label: "刷新", disabled: busy, reason: busyReason, onClick: () => refreshEngine(engine) },
      ]} />
    </>}>
      <PropGroup>
        <Prop label="认证模式">{enumLabel(mode, "不可用")}</Prop>
        <Prop label="状态"><StatusDot tone={tone(engine)}>{enumLabel(pick(state, "status"), "不可用")}</StatusDot></Prop>
        <Prop label="凭据">{pick(sub, "configured") === true ? (mode === "gateway" ? "已同步，当前未使用" : "已配置") : mode === "gateway" && pick(state, "ready") ? "网关凭据就绪" : "未配置"}</Prop>
        <Prop label={engine === "claude" ? "订阅类型" : "套餐"}>{pick(sub, engine === "claude" ? "subscription_type" : "plan_type") || "不可用"}</Prop>
        <Prop label="凭据过期时间">{time(pick(sub, "expires_at"))}</Prop>
        <Prop label="宿主登录目录" hint={engine === "codex" && pick(sub, "host_store.path") ? String(pick(sub, "host_store.path")) : undefined}>{hostStore}</Prop>
        {engine === "codex" && <Prop label="账号"><span className="mono">{pick(sub, "account_id") || "不可用"}</span></Prop>}
      </PropGroup>
      {pick(state, "error") && <Note value={String(pick(state, "error"))} />}
      {mode === "gateway" && pick(sub, "configured") === true && <Note value={`${label} 订阅已同步，但当前是网关认证。到「设置 → 模型与认证」切换后才会使用。`} />}
      {pick(sub, "host_store.mounted") === true && pick(sub, "host_store.writable") !== true && <Note value={String(pick(sub, "host_store.reason") || `宿主 ${label} 登录目录不可写，请以读写方式挂载 ${cred.dir}。`)} />}
      {quota(engine)}
      {pool(engine)}
    </Section>;
  };

  /** 模型目录：Claude Code / Codex 切换着看，不上下堆两张表。 */
  const catalogSection = () => {
    const engine = catalogEngine;
    const bucket = catalogOf(engine);
    const label = LABEL[engine];
    return <Section title="模型目录" desc={`${label} · 来源 ${bucket.source ? enumLabel(bucket.source) : "还没探过"} · ${bucket.count ?? "不可用"} 个模型`} flush
      actions={<>
        <Segmented value={engine} onChange={setCatalogEngine} options={[{ value: "claude", label: LABEL.claude }, { value: "codex", label: LABEL.codex }]} />
        <button type="button" className="secondary sm" disabled={busy} onClick={() => void action(() => refreshNodeModelCatalog(token!, nodeId), "模型目录已重新探测")}>重新探测目录</button>
      </>}>
      {bucket.error && <Note pad value={String(bucket.error)} />}
      {bucket.models.length > 0 && <div className="nw-tw"><table className="nw-table">
        <thead><tr><th>模型</th><th>显示名</th><th className="r">上下文</th><th>默认推理档位</th><th /></tr></thead>
        <tbody>{bucket.models.map((model) => {
          const id = String(model.id || model.name || "");
          return <tr key={id}>
            <td className="main"><code>{id}</code></td><td>{model.display_name || model.name || "-"}</td>
            <td className="r">{number(model.context_window)?.toLocaleString("zh-CN") || "不可用"}</td><td>{model.default_effort || "-"}</td>
            <td className="nw-acts"><button type="button" className="secondary sm" disabled={busy || !id} onClick={() => void action(async () => { const result = await testNodeModelConnection(token!, nodeId, engine, id); if (!result?.ok) throw new Error(String(result?.detail || result?.code || `${id} 连接测试失败`)); }, `${id} 连接测试通过`)}>连接测试</button></td>
          </tr>;
        })}</tbody>
      </table></div>}
      {!bucket.models.length && <EmptyState>节点未返回 {label} 模型目录</EmptyState>}
    </Section>;
  };

  return <div className="nw-tab">
    {error && <ErrorBar>{error}</ErrorBar>}
    {settingsError && <ErrorBar onRetry={() => void loadSettings(true)}>{settingsError}</ErrorBar>}
    <div className="nw-eng-cols">
      {engineCol("claude")}
      {engineCol("codex")}
    </div>
    {catalogSection()}

    <ConfirmDialog
      open={!!confirmClear}
      title={`清除节点 ${confirmClear ? LABEL[confirmClear] : ""} 登录？`}
      body={confirmClear === "codex"
        ? <p className="muted">会删除节点挂载目录里的 Codex 登录文件（auth.json），订阅模式下还会停掉正在跑的 Codex 进程。之后要在物理机重新执行 codex login，再点「从节点 Codex 登录同步」。</p>
        : <p className="muted">会清除节点上同步的 Claude 订阅登录凭据。之后要重新登录 Claude，再点「从节点 Claude 登录同步」。</p>}
      confirmLabel="确认清除"
      danger
      busy={busy}
      onConfirm={() => { const key = confirmClear; setConfirmClear(null); if (key) void action(() => CREDENTIALS[key].clear(token!, nodeId), `${LABEL[key]} 凭据已清除`); }}
      onCancel={() => setConfirmClear(null)}
    />
  </div>;
}
