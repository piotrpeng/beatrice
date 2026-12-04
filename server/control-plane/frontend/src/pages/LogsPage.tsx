/**
 * 日志页 —— **唯一的日志入口**，单位是**日志文件**。
 *
 * 不是「把每一条日志行铺一屏」——那是把过滤工作丢给人。这里只给你**这一天有哪些文件**
 * （文件名、归属、大小、时间），然后**下载**：单个文件，或这一天整包。
 *
 * 归属是**一个面**上的选择——都回答「这份日志归谁」：
 *  - **控制面**：平台自己的进程日志；
 *  - **某台节点**：那台节点的进程日志；
 *  - **某个账号**：它的 daemon（cc-mgr / codex / ssh-helper）与客户端上报。
 * 默认「全部归属」= 上面所有。不预览：日志是文件，看完要留底。
 *
 * 文件列表上方是「客户端健康」：近 7 天客户端上报按版本归类，崩溃设备占比和最近一次崩溃，点了直接定位到那次上报的日志。
 *
 * 日期是唯一的时间维度（日志按天归档，按北京时间分天）。文件名一律是规范名 ``<归属>-<日期>.<扩展名>``。
 * 条件放在 URL：?date= ?scope= ?kind=；账号详情的「查看日志」用 ?operator=<用户名> 预选归属。
 */
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  getLogOptions,
  listClientLogs,
  listLogFiles,
  logFileDownloadUrl,
  type ClientLogUpload,
  type LogFileEntry,
  type LogOptions,
} from "../api";
import { useAuth } from "../auth";
import { accountText, useAccountIndex } from "../components/AccountLabel";
import { Copyable, ErrorBar, Field, Fields, PageBody, PageHeader, Section, usePersistedState } from "../components/ui";
import { IconDownload, IconRefresh } from "../icons";
import "../styles/insights.css";
import { DataGrid, type Col } from "./insights/DataGrid";
import { addDaysISO, errText } from "./insights/format";
import { Chip, OptionList, QueryBar, useUrlParams } from "./insights/query";
import { ClientHealth } from "./insights/clients";

const KIND_LABELS: Record<string, string> = { service: "进程日志", daemon: "守护进程", client: "客户端上报" };
const KIND_TONES: Record<string, string> = { service: "info", daemon: "cyan", client: "purple" };

/** 服务端日志按北京时间分天，页面上的日期和时间都按它显示，跟浏览器所在时区无关。 */
const LOG_TIME_ZONE = "Asia/Shanghai";

function todayBeijing(): string {
  // sv-SE 的日期格式恰好是 YYYY-MM-DD。
  return new Date().toLocaleDateString("sv-SE", { timeZone: LOG_TIME_ZONE });
}

function bytes(value: unknown): string {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return "不可用";
  const units = ["B", "KB", "MB", "GB"];
  let size = Math.max(0, parsed);
  let unit = 0;
  while (size >= 1024 && unit < 3) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit > 1 && size < 10 ? 1 : 0)} ${units[unit]}`;
}

function time(ms: unknown): string {
  const parsed = Number(ms);
  if (!Number.isFinite(parsed) || parsed <= 0) return "-";
  return new Date(parsed).toLocaleString("zh-CN", { hour12: false, timeZone: LOG_TIME_ZONE });
}

/** 下载一个 blob：日志与整包都走这里。 */
function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export default function LogsPage() {
  const { token } = useAuth();
  const accounts = useAccountIndex();
  const textOf = (name: string) => { const op = accounts.get(name); return op ? accountText(op) : name; };
  const [sp, patch] = useUrlParams();
  const [savedScope, setSavedScope] = usePersistedState("logs.scope", "");
  const [savedKind, setSavedKind] = usePersistedState("logs.kind", "");

  const legacyOperator = sp.get("operator") || "";
  const scope = sp.get("scope") ?? (legacyOperator ? `operator:${legacyOperator}` : savedScope);
  const kind = sp.get("kind") ?? savedKind;
  const date = sp.get("date") || todayBeijing();

  const [options, setOptions] = useState<LogOptions>({ date: "", nodes: [], operators: [] });
  const [files, setFiles] = useState<LogFileEntry[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [code, setCode] = useState("");
  const [matches, setMatches] = useState<ClientLogUpload[] | null>(null);
  // 近期客户端上报（不分天），给「客户端健康」归类用
  const [recent, setRecent] = useState<ClientLogUpload[] | null>(null);
  useEffect(() => {
    if (!token) return;
    listClientLogs(token, { limit: 500 }).then((r) => setRecent(r.uploads || []), () => setRecent([]));
  }, [token]);

  const setScope = (next: string) => {
    setSavedScope(next);
    patch({ scope: next, operator: undefined });
  };
  const setKind = (next: string) => {
    setSavedKind(next);
    patch({ kind: next });
  };
  const setDate = (next: string) => patch({ date: next === todayBeijing() ? undefined : next });

  useEffect(() => {
    if (!token) return;
    void getLogOptions(token, { date })
      .then(setOptions)
      .catch(() => setOptions({ date, nodes: [], operators: [] }));
  }, [token, date]);

  const scopeToken = scope.startsWith("operator:") ? scope.slice("operator:".length) : "";

  const load = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const result = await listLogFiles(token, { date, scope: scope || undefined });
      setFiles(result.files || []);
      setErrors((result.errors || []).map((e) => `${e.node_name || e.node_id}：${e.error}`));
    } catch (reason) {
      setError(errText(reason));
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }, [token, date, scope]);
  useEffect(() => {
    void load();
  }, [load]);

  // 单文件下载：带 token 走 fetch 拿 blob（附件响应不能只靠 <a href>）。
  const downloadFile = async (file: LogFileEntry) => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const url = logFileDownloadUrl({ date, rel: file.rel, node_id: file.node_id, scope: scope || undefined });
      const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
      saveBlob(await response.blob(), file.name);
    } catch (reason) {
      setError(errText(reason));
    } finally {
      setBusy(false);
    }
  };

  // 「下载这一天」：控制面把清单里的原始文件打成一个 zip。
  const downloadDay = async () => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const query = new URLSearchParams({ date });
      if (scope) query.set("scope", scope);
      const response = await fetch(`/admin/logs/export?${query}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`导出失败：HTTP ${response.status}`);
      saveBlob(await response.blob(), `kwork-${(scope || "all").replace(":", "-")}-${date}.zip`);
    } catch (reason) {
      setError(errText(reason));
    } finally {
      setBusy(false);
    }
  };

  // 上报里存的 operator 是 user_id，用归属候选项反查用户名（默认 scope 下可能没有候选项）。
  const ownerOf = (row: ClientLogUpload) => options.operators.find((op) => op.id && op.id === row.operator)?.username;
  const focusUpload = (row: ClientLogUpload) => {
    const owner = ownerOf(row);
    if (owner) {
      setSavedScope(`operator:${owner}`);
      patch({ date: row.day === todayBeijing() ? undefined : row.day, scope: `operator:${owner}`, operator: undefined });
    } else {
      patch({ date: row.day === todayBeijing() ? undefined : row.day });
    }
  };

  // 按编号定位：编号唯一，列出那一次上报（正文仍在清单里按天取）。大小写、连字符服务端会规整。
  const searchByCode = async (event: FormEvent) => {
    event.preventDefault();
    if (!token || !code.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await listClientLogs(token, { code: code.trim(), operator: scopeToken || undefined });
      const rows = result.uploads || [];
      setMatches(rows);
      if (rows.length === 1) focusUpload(rows[0]);
      else if (!rows.length) setError("没有找到这个编号的上报记录。");
    } catch (reason) {
      setError(errText(reason));
    } finally {
      setBusy(false);
    }
  };

  const shown = useMemo(() => (kind ? files.filter((f) => f.kind === kind) : files), [files, kind]);
  const totalBytes = useMemo(() => shown.reduce((sum, f) => sum + Number(f.bytes || 0), 0), [shown]);

  const scopeLabel = (s: string) => {
    if (s === "service") return "控制面";
    if (s.startsWith("node:")) return options.nodes.find((n) => `node:${n.id}` === s)?.name || s.slice(5);
    if (s.startsWith("operator:")) return textOf(s.slice(9));
    return s;
  };

  const cols: Col<LogFileEntry>[] = [
    { key: "name", label: "文件", w: "2.2fr", sort: (f) => f.name, render: (f) => <span className="c fname" title={f.name}>{f.name}</span> },
    { key: "kind", label: "类别", w: "110px", sort: (f) => f.kind, render: (f) => <span className="c"><span className={`tag ${KIND_TONES[f.kind] || ""}`}>{KIND_LABELS[f.kind] || f.group}</span></span> },
    { key: "owner", label: "归属", w: "1.2fr", sort: (f) => (f.kind === "service" ? f.node_name || f.node_id : f.owner), render: (f) => <span className="c t2">{f.kind === "service" ? f.node_name || f.node_id : textOf(f.owner)}</span> },
    { key: "size", label: "大小", w: "90px", align: "r", sort: (f) => Number(f.bytes || 0), render: (f) => <span className="c r num">{bytes(f.bytes)}</span> },
    { key: "mtime", label: "更新时间（北京时间）", w: "190px", align: "r", sort: (f) => Number(f.mtimeMs || 0), render: (f) => <span className="c r num">{time(f.mtimeMs)}</span> },
    {
      key: "dl",
      label: "",
      w: "48px",
      align: "r",
      render: (f) => (
        <span className="c r">
          <button className="icon-btn" title="下载" aria-label={`下载 ${f.name}`} disabled={busy} onClick={() => void downloadFile(f)} type="button">
            <IconDownload />
          </button>
        </span>
      ),
    },
  ];

  const hasFilter = !!(scope || kind);

  return (
    <>
      <PageHeader
        title="日志"
        busy={busy}
        actions={
          <>
            <button className="secondary" disabled={busy} onClick={() => void downloadDay()} type="button">
              <IconDownload />下载这一天
            </button>
            <button className="icon-btn" disabled={busy} onClick={() => void load()} title="刷新" type="button">
              <IconRefresh />
            </button>
          </>
        }
      />
      <PageBody>
        <QueryBar
          onClear={hasFilter ? () => { setSavedScope(""); setSavedKind(""); patch({ scope: "", kind: "", operator: undefined }); } : undefined}
          right={
            <form className="qbar-code" onSubmit={(e) => void searchByCode(e)}>
              <input
                placeholder="按上报编号查"
                aria-label="上报编号"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
              <button className="secondary sm" disabled={busy || !code.trim()} type="submit">查编号</button>
            </form>
          }
        >
          <Chip label="日期（北京时间）" value={date}>
            {(close) => {
              const today = todayBeijing();
              return (
                <>
                  <OptionList
                    searchAt={99}
                    value={date}
                    options={[0, 1, 2].map((n) => {
                      const d = addDaysISO(today, -n);
                      return { value: d, label: n === 0 ? "今天" : n === 1 ? "昨天" : "前天", hint: d };
                    })}
                    onPick={(v) => {
                      setDate(v);
                      close();
                    }}
                  />
                  <div className="qchip-custom">
                    <div className="qchip-group">指定日期</div>
                    <div className="row">
                      <input
                        type="date"
                        value={date}
                        max={today}
                        onChange={(e) => {
                          if (e.target.value) setDate(e.target.value);
                        }}
                      />
                    </div>
                  </div>
                </>
              );
            }}
          </Chip>
          <Chip label="归属" value={scope ? scopeLabel(scope) : undefined} onClear={() => setScope("")}>
            {(close) => (
              <OptionList
                value={scope}
                empty="没有可选的归属"
                options={[
                  { value: "service", label: "控制面", group: "平台" },
                  ...options.nodes.map((n) => ({ value: `node:${n.id}`, label: n.name, group: "节点" })),
                  ...options.operators.map((o) => ({
                    value: `operator:${o.username}`,
                    label: textOf(o.username),
                    hint: o.home_node_name || o.home_node_id,
                    group: "账号",
                  })),
                ]}
                onPick={(v) => {
                  setScope(v);
                  close();
                }}
              />
            )}
          </Chip>
          <Chip label="类别" value={kind ? KIND_LABELS[kind] : undefined} onClear={() => setKind("")}>
            {(close) => (
              <OptionList
                searchAt={99}
                value={kind}
                options={Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }))}
                onPick={(v) => {
                  setKind(v);
                  close();
                }}
              />
            )}
          </Chip>
        </QueryBar>

        {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
        {errors.map((item) => <p className="resource-warning" key={item}>{item}</p>)}

        {matches && matches.length > 0 && (
          <>
            {matches.map((row) => (
              <Section
                key={`${row.node_id}/${row.day}/${row.uploadCode}`}
                title={<Copyable text={row.uploadCode}>{row.uploadCode}</Copyable>}
                actions={
                  <>
                    <button className="quiet sm" type="button" onClick={() => focusUpload(row)}>看这天的日志</button>
                    <button className="quiet sm" type="button" onClick={() => setMatches(null)}>收起</button>
                  </>
                }
              >
                <Fields>
                  <Field label="账号">{ownerOf(row) ? textOf(ownerOf(row)!) : row.operator || "-"}</Field>
                  <Field label="平台">{[row.platform, row.arch].filter(Boolean).join(" ") || "-"}</Field>
                  <Field label="应用版本">{row.appVersion || "-"}</Field>
                  <Field label="系统">{row.osVersion || "-"}</Field>
                  <Field label="原因">{row.reason || "-"}</Field>
                  <Field label="上传时间（北京时间）">{time(row.receivedAt)}</Field>
                  <Field label="日期">{row.day}</Field>
                  <Field label="节点">{row.node_name || row.node_id}</Field>
                </Fields>
              </Section>
            ))}
          </>
        )}

        <ClientHealth
          uploads={recent || []}
          loading={!recent}
          onOpen={(u) => {
            setMatches([u]);
            focusUpload(u);
          }}
        />

        <DataGrid
          title="文件"
          desc={`${shown.length} 个文件 · 共 ${bytes(totalBytes)}`}
          cols={cols}
          rows={shown}
          rowKey={(f) => `${f.node_id}-${f.rel}`}
          loading={!loaded}
          empty="这一天没有日志文件。换一天，或换归属。"
        />
      </PageBody>
    </>
  );
}
