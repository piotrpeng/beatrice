// 模型目录 / 模型分组 / 额度 / 平台设置共用：设置读写、目录辅助函数、设置页布局壳。
import { ReactNode, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  getGlobalControlSettings,
  updateGlobalControlSettings,
  type ControlSettings,
  type ControlSettingsPatch,
  type EffortSource,
  type GlobalCatalogModel,
  type GlobalModelCatalog,
  type GlobalModelCatalogMeta,
  type GlobalModelOverride,
  type ModelEngine,
} from "../../api";
import { toast } from "../../components/ui";
import "../../styles/settings.css";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const notifyOk = (text: string) => toast(text);
export const notifyErr = (text: string) => toast(text, { ms: 8000 });

/** token 数按中文量级显示，与账号详情页一致 */
export function tokens(value: unknown): string {
  const n = Number(value || 0);
  // 去掉末尾多余的 0：100.00亿 → 100亿，73.50万 → 73.5万
  if (n >= 100_000_000) return `${Number((n / 100_000_000).toFixed(2))}亿`;
  if (n >= 10_000) return `${Number((n / 10_000).toFixed(2))}万`;
  return String(n);
}

// ── 布局：左分区导航 + 右内容；当前分区写进 ?section=
export function useSection<T extends string>(ids: readonly T[], fallback: T): [T, (s: T) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get("section") ?? "";
  const section = (ids as readonly string[]).includes(raw) ? (raw as T) : fallback;
  return [section, (s) => setParams({ section: s }, { replace: true })];
}

export function SetLayout<T extends string>({
  title,
  items,
  section,
  onSection,
  children,
}: {
  title: string;
  items: { id: T; label: string; dirty?: boolean }[];
  section: T;
  onSection: (s: T) => void;
  children: ReactNode;
}) {
  return (
    <div className="set-shell">
      <nav className="set-nav" aria-label={title}>
        <h1>{title}</h1>
        <div className="grp">
          {items.map((item) => (
            <button key={item.id} type="button" className={`nav${item.id === section ? " on" : ""}`} onClick={() => onSection(item.id)}>
              {item.label}
              {item.dirty && <i className="set-dot" title="有未保存的修改" />}
            </button>
          ))}
        </div>
      </nav>
      <div className="set-c">
        <div className="set-in">{children}</div>
      </div>
    </div>
  );
}

export function Note({ tone, children }: { tone?: "warn" | "err"; children: ReactNode }) {
  return (
    <div className={`set-note${tone === "err" ? " err" : ""}`}>
      {tone === "warn" && <i className="dot warn" />}
      <span>{children}</span>
    </div>
  );
}

// ── 设置读写
export function useControlSettings(token: string | null) {
  const [settings, setSettings] = useState<ControlSettings | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(false);
  const reload = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      setSettings(await getGlobalControlSettings(token));
      setLoadError("");
    } catch (error) {
      setLoadError(`全局设置读取失败：admin_platform_settings_get · ${errorMessage(error)}`);
    } finally {
      setLoading(false);
    }
  }, [token]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { settings, setSettings, loadError, loading, reload };
}

/** 保存全局设置；成功返回最新设置，失败 toast 并返回 null。 */
export async function saveSettings(token: string, patch: ControlSettingsPatch, success: string): Promise<ControlSettings | null> {
  try {
    const result = await updateGlobalControlSettings(token, patch);
    if (result.probe?.ok === false && result.probe.error) notifyErr(`已保存，但网关探测失败：${result.probe.error}`);
    else notifyOk(result.note || success);
    return result;
  } catch (error) {
    notifyErr(`全局设置保存失败：admin_platform_settings_set · ${errorMessage(error)}`);
    return null;
  }
}

// ── 认证模式 / 目录辅助（两个引擎对等，按引擎传参）
export const AUTH_LABELS: Record<string, string> = {
  gateway: "网关认证",
  claude_subscription: "订阅认证",
};

/** 两个引擎的认证模式各一份：目录是否匹配、覆盖能不能编辑，都按该引擎自己的模式判。 */
export function savedAuthModes(settings: ControlSettings | null): Record<ModelEngine, string> {
  const base = settings?.auth?.mode || "gateway";
  return { claude: base, codex: settings?.auth?.engines?.codex || base };
}

export function catalogMatchesAuthMode(
  catalog: { source?: string | null; auth_mode?: string | null } | null | undefined,
  authMode: string,
): boolean {
  const catalogMode = catalog?.auth_mode || "";
  if (catalogMode) return catalogMode === authMode;
  const catalogSource = catalog?.source || "";
  if (!catalogSource) return false;
  if (authMode === "claude_subscription") return /^(anthropic|subscription|static)/.test(catalogSource);
  return /^(gateway|fallback)/.test(catalogSource);
}

export function engineCatalog(settings: ControlSettings | null, engine: ModelEngine): GlobalModelCatalog | undefined {
  return engine === "codex" ? settings?.codex_catalog : settings?.catalog;
}

export function engineCatalogModels(settings: ControlSettings | null, authMode: string, engine: ModelEngine): GlobalCatalogModel[] {
  const catalog = engineCatalog(settings, engine);
  if (!catalogMatchesAuthMode(catalog, authMode)) return [];
  if (catalog?.models?.length) return catalog.models;
  return (catalog?.model_ids || []).map((id: string) => ({ id }));
}

export function engineCatalogMeta(settings: ControlSettings | null, engine: ModelEngine): GlobalModelCatalogMeta {
  return (engine === "codex" ? settings?.codex_catalog_meta : settings?.catalog_meta) || {};
}

export function engineHasCatalog(settings: ControlSettings | null, authMode: string, engine: ModelEngine): boolean {
  const catalog = engineCatalog(settings, engine);
  if (!catalogMatchesAuthMode(catalog, authMode)) return false;
  return Boolean(catalog?.models?.length || catalog?.model_ids?.length);
}

export function engineOverrides(settings: ControlSettings | null, engine: ModelEngine): Record<string, GlobalModelOverride> {
  return settings?.model_overrides?.[engine] || {};
}

/** 某引擎某分区的目录视图：认证模式、目录是否匹配、是否在后台获取、是否需要刷新。 */
export function engineCatalogView(settings: ControlSettings | null, engine: ModelEngine) {
  const authMode = savedAuthModes(settings)[engine];
  const catalog = engineCatalog(settings, engine);
  const meta = engineCatalogMeta(settings, engine);
  const hasCatalog = engineHasCatalog(settings, authMode, engine);
  const hasRaw = Boolean(catalog?.models?.length || catalog?.model_ids?.length);
  const mismatch = hasRaw && !catalogMatchesAuthMode(catalog, authMode);
  const pending = settings !== null && !hasCatalog && Boolean(meta.loading || meta.pending);
  return { authMode, catalog, meta, hasCatalog, mismatch, pending, models: engineCatalogModels(settings, authMode, engine) };
}

/** 分组勾选的候选：当期目录（按该引擎当前认证模式）+ 手工添加的模型（服务端会注入目录，这里兜底）。 */
export function engineCandidateIds(settings: ControlSettings | null, engine: ModelEngine): string[] {
  const live = engineCatalogModels(settings, savedAuthModes(settings)[engine], engine).map((m) => m.id);
  const manual = Object.entries(engineOverrides(settings, engine)).filter(([, ov]) => ov.manual).map(([id]) => id);
  return Array.from(new Set([...live, ...manual])).sort();
}

export const CLAUDE_CONTEXT_STANDARD = 200_000;
export const CLAUDE_CONTEXT_1M = 1_000_000;

export function isClaudeModelId(modelId: string): boolean {
  const bare = modelId.replace(/\[[^\]]*\]$/, "").trim().toLowerCase();
  return bare.startsWith("claude") || bare === "opus" || bare === "sonnet" || bare === "haiku";
}

export function claudeContextWindow(value: number): number {
  return value >= CLAUDE_CONTEXT_1M ? CLAUDE_CONTEXT_1M : CLAUDE_CONTEXT_STANDARD;
}

export function shortWindow(value?: number): string {
  if (!value) return "";
  if (value >= 1_000_000) return `${Math.round(value / 1_000_000)}M`;
  return `${Math.round(value / 1000)}K`;
}

export function displayContextWindow(modelId: string, value?: number | null): number | undefined {
  if (value == null || !Number.isFinite(value) || value <= 0) return undefined;
  return isClaudeModelId(modelId) ? claudeContextWindow(value) : value;
}

/** 档位来源徽标：真值（实测减法 / 上报 / codex 自带目录）与猜测（基线未核实）一眼可分。
 *
 * 探测**只在 per-model 基线上做减法**：基线按模型给（codex 自带目录 > 按模型名），
 * 探测只拿掉上游明确拒绝的档。所以两个结论分开标：
 * - ``confidence``：high = 真拿掉了档（有模型级证据，标「实测」）；low = 上游一个都没拒，
 *   集合就是基线、没获模型级核实（标「推测（未核实）」）。这跟「网关是否校验 effort」是
 *   两件事，不能混。
 * - ``native_effort_effective``：该引擎原生通道（Claude→messages、Codex→responses）认不认
 *   effort。false 时档位本身可能对，但该引擎经这条网关发送时 effort 可能不生效，要单独提醒。
 */
export function effortSourceBadge(source: EffortSource | null | undefined) {
  if (!source) return <span className="muted">-</span>;
  switch (source.source) {
    case "custom":
      return <span className="badge">自定义</span>;
    case "probe": {
      const channelMuted = source.native_effort_effective === false;
      const lowConf = source.confidence === "low";
      const protocolLabel = source.native_protocol === "messages" ? "Anthropic 端点" : `${source.native_protocol} 端点`;
      const rejected = source.rejected || [];
      const rejectedHint = rejected.length ? `上游拒绝了 ${rejected.join("、")}，已从基线里去掉` : "上游未拒绝基线里的任何档，档位为基线值";
      return (
        <>
          <span className={lowConf ? "badge warn" : "badge ok"} title={lowConf ? rejectedHint : source.detail || undefined}>
            {lowConf ? "推测（未核实）" : "实测"}
          </span>
          {channelMuted && (
            <span className="badge warn" title={source.channel_note || `${protocolLabel}不识别 effort`}>
              {protocolLabel}不识别 effort
            </span>
          )}
        </>
      );
    }
    case "reported":
      return <span className="badge">目录上报</span>;
    case "bundled":
      return <span className="badge">Codex 自带目录</span>;
    default:
      return <span className="badge" title="上游未提供能力信息，按模型名基线，可能不准">推测（未探测）</span>;
  }
}

const TEST_ERROR_LABELS: Record<string, string> = {
  AUTH_INVALID: "API Key 无效或未授权",
  AUTH_FORBIDDEN: "无权访问该模型",
  MODEL_NOT_FOUND: "模型不存在或无权使用",
  RATE_LIMITED: "上游限流，请稍后重试",
  QUOTA_EXCEEDED: "额度不足或已达到用量上限",
  ENDPOINT_NOT_FOUND: "上游不支持 Messages 接口",
  WIRE_INCOMPATIBLE: "上游 Messages 协议不兼容",
  UPSTREAM_ERROR: "上游服务异常",
  UPSTREAM_UNREACHABLE: "无法连接上游服务",
  TIMEOUT: "连接上游超时",
  INVALID_RESPONSE: "上游响应格式异常",
};

export function testFailure(code?: string, status?: number | string, detail?: string): string {
  if (code && TEST_ERROR_LABELS[code]) return TEST_ERROR_LABELS[code];
  const signature = `${status || ""} ${detail || ""}`.toLowerCase();
  const statusNumber = Number(status);
  if (statusNumber === 401 || /unauthorized|authentication|invalid.api.key/.test(signature)) return "API Key 无效或未授权";
  if (statusNumber === 403 || /forbidden|permission.denied/.test(signature)) return "无权访问该模型";
  if (statusNumber === 404 || /not.found/.test(signature)) return "模型不存在或无权使用";
  if (statusNumber === 429 || /rate.limit/.test(signature)) return "上游限流，请稍后重试";
  if (statusNumber >= 500 || /upstream|service.unavailable|bad gateway/.test(signature)) return "上游服务异常";
  if (/timeout|timed out/.test(signature)) return "连接上游超时";
  if (/network|connection|fetch failed|dns|econn/.test(signature)) return "无法连接上游服务";
  return detail || "连接测试失败，请检查模型与上游配置";
}
