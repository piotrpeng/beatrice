// 概览 / 用量 / 合规 / 日志共用的数字与日期格式。

/** 总 token 用中文量级：万 / 亿（不用 k/M），与账号详情用量页一致 */
export function fmt(n: number) {
  const v = Number(n) || 0;
  if (v === 0) return "0";
  if (Math.abs(v) >= 100_000_000) return `${(v / 100_000_000).toFixed(2).replace(/\.?0+$/, "")}亿`;
  return `${(v / 10_000).toFixed(2).replace(/\.?0+$/, "")}万`;
}

/** 完整数字（tooltip / 副行用），带千分位 */
export function fmtExact(n: number) {
  return Math.round(Number(n) || 0).toLocaleString("en-US");
}

/** 把 "1.84亿" 拆成数字和量级，数字条里量级用小号灰字。 */
export function fmtParts(n: number): { num: string; unit: string } {
  const s = fmt(n);
  return { num: s.slice(0, -1), unit: s.slice(-1) };
}

export function fmtCost(n: number) {
  const v = Number(n || 0);
  return `$${v.toFixed(Math.abs(v) >= 1 ? 2 : 4)}`;
}

/** 缓存命中率 = 缓存命中 /（缓存命中 + 缓存写入 + 未命中的 input） */
export function fmtCacheHitRate(t: { input_tokens?: number; cache_read_tokens?: number; cache_creation_tokens?: number }) {
  const read = Number(t.cache_read_tokens || 0);
  const denom = read + Number(t.cache_creation_tokens || 0) + Number(t.input_tokens || 0);
  return denom > 0 ? `${((read / denom) * 100).toFixed(1)}%` : "—";
}

const two = (n: number) => String(n).padStart(2, "0");

export function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

export function addDaysISO(iso: string, n: number) {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** 两个日期（含两端）之间的天数。 */
export function daysBetween(start: string, end: string) {
  return Math.round((new Date(end + "T00:00:00").getTime() - new Date(start + "T00:00:00").getTime()) / 86400000) + 1;
}

export const ENGINE_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };
export function engineLabel(engine?: string | null): string {
  return (engine && ENGINE_LABELS[engine]) || engine || "未记录";
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
