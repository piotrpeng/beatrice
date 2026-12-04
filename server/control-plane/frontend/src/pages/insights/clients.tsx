// 从客户端日志上报里看客户端：按版本归类崩溃（日志页），各版本装机分布（发版页）。
// 口径：只看得到上报过日志的设备（每天自动上报一次、崩溃后补报、用户手动反馈），不是全量装机数。
import type { ClientLogUpload } from "../../api";
import { EmptyState, Section } from "../../components/ui";

const DAY = 86400000;
export const isCrash = (u: ClientLogUpload) => !!(u.crashToken || u.crashAtMs);
const deviceOf = (u: ClientLogUpload) => u.deviceId || u.userId || u.operator || u.uploadCode;

export function versionLabel(v?: string) {
  if (!v) return "未知版本";
  if (v === "0.0.0") return "开发版";
  if (v.startsWith("acc-")) return "验收测试";
  return `v${v}`;
}

/** 版本号从新到旧；开发版、测试版排最后。 */
export function versionCmp(a: string, b: string) {
  const norm = (v: string) => (/^\d+(\.\d+)*$/.test(v) && v !== "0.0.0" ? v.split(".").map(Number) : null);
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return x ? -1 : y ? 1 : a.localeCompare(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
  return 0;
}

type VersionRow = { version: string; devices: number; crashDevices: number; crashes: number; manual: number; lastCrash?: ClientLogUpload };

export function versionHealth(uploads: ClientLogUpload[], days = 7): VersionRow[] {
  const since = Date.now() - days * DAY;
  const by = new Map<string, { devs: Set<string>; crashDevs: Set<string>; crashes: number; manual: number; lastCrash?: ClientLogUpload }>();
  for (const u of uploads) {
    if ((u.receivedAt || 0) < since) continue;
    // 验收用例上报的假版本号（acc-…）合成一行
    const v = u.appVersion?.startsWith("acc-") ? "acc-" : u.appVersion || "";
    const cur = by.get(v) || { devs: new Set(), crashDevs: new Set(), crashes: 0, manual: 0 };
    cur.devs.add(deviceOf(u));
    if (isCrash(u)) {
      cur.crashes += 1;
      cur.crashDevs.add(deviceOf(u));
      if (!cur.lastCrash || (u.receivedAt || 0) > (cur.lastCrash.receivedAt || 0)) cur.lastCrash = u;
    }
    if (u.reason === "manual") cur.manual += 1;
    by.set(v, cur);
  }
  return [...by.entries()]
    .map(([version, c]) => ({ version, devices: c.devs.size, crashDevices: c.crashDevs.size, crashes: c.crashes, manual: c.manual, lastCrash: c.lastCrash }))
    .sort((a, b) => versionCmp(a.version, b.version));
}

/** 每台设备最近一次上报的版本 → 各版本台数。 */
export function deviceSpread(uploads: ClientLogUpload[], days = 14) {
  const since = Date.now() - days * DAY;
  const latest = new Map<string, ClientLogUpload>();
  for (const u of uploads) {
    if ((u.receivedAt || 0) < since || u.appVersion?.startsWith("acc-")) continue;
    const d = deviceOf(u);
    const cur = latest.get(d);
    if (!cur || (u.receivedAt || 0) > (cur.receivedAt || 0)) latest.set(d, u);
  }
  const by = new Map<string, number>();
  for (const u of latest.values()) by.set(u.appVersion || "", (by.get(u.appVersion || "") || 0) + 1);
  return { total: latest.size, rows: [...by.entries()].map(([version, n]) => ({ version, n })).sort((a, b) => versionCmp(a.version, b.version)) };
}

/** 日志页顶部：近 7 天按客户端版本归类的崩溃，崩溃设备占比条，最近一次崩溃可直接定位。 */
export function ClientHealth({ uploads, loading, onOpen }: { uploads: ClientLogUpload[]; loading?: boolean; onOpen: (u: ClientLogUpload) => void }) {
  const rows = versionHealth(uploads);
  const devs = new Set(uploads.filter((u) => (u.receivedAt || 0) >= Date.now() - 7 * DAY).map(deviceOf)).size;
  const crashDevs = new Set(uploads.filter((u) => isCrash(u) && (u.receivedAt || 0) >= Date.now() - 7 * DAY).map(deviceOf)).size;
  const worst = [...rows].filter((r) => r.crashes).sort((a, b) => b.crashes - a.crashes)[0];
  return (
    <Section
      title="客户端健康 · 近 7 天"
      desc={loading ? "正在读上报…" : `${devs} 台设备上报过日志，${crashDevs} 台崩溃过${worst ? `；崩溃最集中在 ${versionLabel(worst.version)}（${worst.crashes} 次）` : ""}。只看得到上报过的设备`}
      flush
    >
      {rows.length ? (
        <div className="ch">
          <div className="ch-row th">
            <span>版本</span>
            <span>崩溃设备占比</span>
            <span className="r">上报设备</span>
            <span className="r">崩溃</span>
            <span className="r">手动反馈</span>
            <span>最近一次崩溃</span>
          </div>
          {rows.map((r) => {
            const pct = r.devices ? (r.crashDevices / r.devices) * 100 : 0;
            return (
              <div key={r.version} className={`ch-row${r.crashes ? " hot" : ""}`}>
                <span className="ch-ver">{versionLabel(r.version)}{r.version === "0.0.0" && <em>0.0.0</em>}</span>
                <span className="ch-bar" title={`${r.crashDevices} / ${r.devices} 台崩溃过`}>
                  <span className="ch-track"><i style={{ width: `${pct}%` }} /></span>
                  <em>{r.crashDevices ? `${Math.round(pct)}%` : "0"}</em>
                </span>
                <span className="r num">{r.devices}</span>
                <span className="r num">{r.crashes ? <b className="ch-bad">{r.crashes}</b> : <span className="faint">0</span>}</span>
                <span className="r num">{r.manual || <span className="faint">0</span>}</span>
                <span>{r.lastCrash ? <button type="button" className="quiet sm" onClick={() => onOpen(r.lastCrash!)}>{r.lastCrash.uploadCode} · 看日志</button> : <span className="faint">—</span>}</span>
              </div>
            );
          })}
        </div>
      ) : (
        <EmptyState loading={loading}>近 7 天没有客户端上报</EmptyState>
      )}
    </Section>
  );
}
