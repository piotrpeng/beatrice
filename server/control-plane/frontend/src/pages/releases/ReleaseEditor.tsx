// 发版详情页 / 新建页的编辑区：顶部是版本号和状态；左边主区依次是版本信息、平台安装包、更新公告，右边属性栏（跟着滚动）放状态、发布前检查和保存 / 发布按钮。
import { useEffect, useMemo, useState } from "react";
import { rpc } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { Card, DetailLayout, EmptyState, ErrorBar, Field, Fields, MoreMenu, Prop, PropGroup, Ring, Section, StatusDot, toast } from "../../components/ui";
import type { ClientLogUpload } from "../../api";
import { deviceSpread, versionHealth } from "../insights/clients";
import { todayISO, errText } from "../insights/format";
import AssetsEditor from "./AssetsEditor";
import NoticeEditor from "./NoticeEditor";
import { MAX_ASSET_BYTES, PLATFORMS, editableAll, emptyContent, isSemver, publishChecks, releaseFrom, serializeAll, statusOf, type Assets, type NoticeContent, type Release } from "./model";

type Confirm = "publish" | "withdraw" | null;

export default function ReleaseEditor({
  token,
  release,
  currentVersion,
  onSaved,
  onChanged,
  onDirty,
  uploads,
}: {
  token: string;
  /** 近期客户端日志上报，用来看这个版本铺开了多少台、崩溃多不多；null = 还在读 */
  uploads?: ClientLogUpload[] | null;
  /** null = 新建 */
  release: Release | null;
  currentVersion: string | null;
  onSaved: (version: string) => void;
  onChanged: () => void;
  onDirty: (dirty: boolean) => void;
}) {
  const existing = release?.version ?? null;
  const [loaded, setLoaded] = useState(!existing);
  const [loadErr, setLoadErr] = useState("");
  const [err, setErr] = useState("");
  const [status, setStatus] = useState<Release["status"]>(release?.status ?? "draft");
  const [version, setVersion] = useState(existing ?? "");
  const [date, setDate] = useState(release?.date ?? todayISO());
  const [assets, setAssets] = useState<Assets>({});
  const [content, setContent] = useState<NoticeContent>(emptyContent());
  const [baseline, setBaseline] = useState("");
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [busy, setBusy] = useState(false);

  const apply = (r: Release) => {
    const nextAssets = r.assets ?? {};
    const nextContent = editableAll(r.contentByLocale);
    setStatus(r.status);
    setVersion(r.version);
    setDate(r.date);
    setAssets(nextAssets);
    setContent(nextContent);
    setBaseline(JSON.stringify({ date: r.date, assets: nextAssets, content: serializeAll(nextContent) }));
    setLoaded(true);
  };

  useEffect(() => {
    if (!existing) {
      setBaseline(JSON.stringify({ date, assets: {}, content: serializeAll(emptyContent()) }));
      return;
    }
    let alive = true;
    rpc(token, "admin_client_release_get", { version: existing })
      .then((res) => alive && apply(releaseFrom(res) ?? (release as Release)))
      .catch((e) => alive && setLoadErr(errText(e)));
    return () => {
      alive = false;
    };
    // 父级用 key 切换版本，这里只在挂载时加载一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const snapshot = useMemo(() => JSON.stringify({ date, assets, content: serializeAll(content) }), [date, assets, content]);
  const modified = loaded && snapshot !== baseline;
  useEffect(() => onDirty(modified), [modified, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  const readOnly = status === "published";
  const isCurrent = existing !== null && currentVersion === existing;
  const checks = publishChecks({ version, assets, content, uploading });
  const blocked = checks.filter((c) => c.blocking && !c.ok);
  const stat = statusOf({ status }, isCurrent);
  // 格式或长度不合规时不允许保存草稿，和服务端的校验保持一致
  const versionOk = isSemver(version);
  const limitsOk = checks.find((c) => c.key === "limits")?.ok !== false;

  const save = async () => {
    setSaving(true);
    setErr("");
    try {
      await rpc(token, "admin_client_release_save", {
        version: version.trim(),
        date,
        assets,
        contentByLocale: serializeAll(content),
      });
      toast(`版本 ${version.trim()} 已保存`);
      setBaseline(snapshot);
      if (!existing) onSaved(version.trim());
      else onChanged();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const run = async () => {
    if (!confirm || !existing) return;
    setBusy(true);
    setErr("");
    try {
      await rpc(token, confirm === "publish" ? "admin_client_release_publish" : "admin_client_release_withdraw", { version: existing });
      toast(`版本 ${existing} ${confirm === "publish" ? "已发布" : "已撤回"}`);
      setConfirm(null);
      setStatus(confirm === "publish" ? "published" : "withdrawn");
      onChanged();
    } catch (e) {
      setErr(errText(e));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };

  if (loadErr) return <ErrorBar>{loadErr}</ErrorBar>;
  if (!loaded) return <Card><EmptyState loading>加载中…</EmptyState></Card>;

  // 按钮灰掉但检查清单里看不出原因的两种情况；其余原因就是清单里没过的那几项
  const saveFirst = !existing ? "先保存草稿，再发布" : modified ? "有未保存的修改，先保存草稿" : "";
  const publishBlocked = Boolean(saveFirst) || blocked.length > 0;

  const distribution = readOnly
    ? isCurrent
      ? "本版本是当前分发版本，符合平台的客户端可检测并下载。已发布的版本不能再修改；要改内容请先撤回，或发布新版本。"
      : "历史版本：已被更新的版本取代，不再作为分发目标。已发布的版本不能再修改。"
    : status === "withdrawn"
      ? "已撤回：停止继续分发，已安装的客户端不会降级。修改后可重新保存草稿并发布。"
      : "草稿：发布后，符合平台的客户端才可检测并下载该版本。";

  const aside = (
    <>
      <PropGroup title="状态">
        <Prop label="版本状态" hint={existing ? distribution : undefined}>
          <StatusDot tone={stat.tone}>{existing ? stat.label : "草稿（未保存）"}</StatusDot>
        </Prop>
      </PropGroup>
      {existing && (() => {
        if (!uploads) return null;
        const spread = deviceSpread(uploads);
        const on = spread.rows.find((r) => r.version === existing)?.n || 0;
        const health = versionHealth(uploads).find((r) => r.version === existing);
        const plats = PLATFORMS.filter((p) => release?.assets?.[p]).length;
        return (
          <section className="prop-group rel-reach">
            <h3>版本覆盖</h3>
            <div className="rel-reach-grid">
              <div>
                <Ring value={spread.total ? (on / spread.total) * 100 : 0} size={48} tone="ok" label={`${spread.total ? Math.round((on / spread.total) * 100) : 0}%`} />
                <span>近 14 天上报设备<b>{on} / {spread.total}</b></span>
              </div>
              <div>
                <Ring value={health?.devices ? (health.crashDevices / health.devices) * 100 : 0} size={48} tone={health?.crashDevices ? (health.devices < 5 ? "warn" : "bad") : "ok"} label={health?.devices ? `${health.crashDevices}/${health.devices}` : "—"} />
                <span>近 7 天崩溃设备<b>{health ? `${health.crashDevices} 台 · ${health.crashes} 次` : "没有上报"}</b>{health && health.devices < 5 && <em className="rel-few">样本少</em>}</span>
              </div>
              <div>
                <Ring value={(plats / PLATFORMS.length) * 100} size={48} tone={plats === PLATFORMS.length ? "ok" : "warn"} label={`${plats}/${PLATFORMS.length}`} />
                <span>平台安装包<b>{plats === PLATFORMS.length ? "齐了" : `缺 ${PLATFORMS.length - plats} 个`}</b></span>
              </div>
            </div>
          </section>
        );
      })()}
      {!readOnly && (
        <section className="prop-group rel-checks">
          <h3>发布前检查</h3>
          <ul>
            {checks.map((c) => (
              <li key={c.key} className={c.ok ? "ok" : c.blocking ? "bad" : "warn"}>
                <i aria-hidden>{c.ok ? "✓" : "✗"}</i>
                <span>
                  {c.label}
                  {c.detail && <em>{c.detail}</em>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!readOnly && (
        <div className="rel-side-actions">
          <button type="button" className="secondary" onClick={() => void save()} disabled={saving || uploading || !versionOk || !limitsOk || !date || (Boolean(existing) && !modified)}>
            保存草稿
          </button>
          <button type="button" onClick={() => setConfirm("publish")} disabled={publishBlocked || saving}>
            发布
          </button>
          {saving && <p role="status" className="rel-side-hint">正在保存草稿…</p>}
          {!saving && saveFirst && <p className="rel-side-hint">{saveFirst}</p>}
        </div>
      )}
    </>
  );

  return (
    <div className="rel-editor">
      <div className="rel-head">
        <div className="rel-title">
          <h2>{existing ? `v${existing}` : "新建发版"}</h2>
          {existing && <StatusDot tone={stat.tone}>{stat.label}</StatusDot>}
          {modified && existing && <span className="rel-dirty">有未保存的修改</span>}
        </div>
        {isCurrent && <MoreMenu items={[{ key: "withdraw", label: "撤回此版本", danger: true, onClick: () => setConfirm("withdraw") }]} />}
      </div>
      {err && <ErrorBar>{err}</ErrorBar>}

      <DetailLayout aside={aside}>
        <Section title="版本信息">
          <Fields min={220}>
            <Field
              label="版本"
              hint={
                version.trim() && !versionOk ? (
                  <span className="err">版本号要是严格 SemVer，如 1.2.3 或 1.2.3-beta.1</span>
                ) : !existing && Object.keys(assets).length > 0 ? (
                  "已上传安装包，改版本号需重新新建"
                ) : undefined
              }
            >
              <input
                value={version}
                onChange={(e) => setVersion(e.target.value)}
                placeholder="1.2.3"
                aria-label="版本"
                disabled={Boolean(existing) || Object.keys(assets).length > 0}
              />
            </Field>
            <Field label="发布日期">
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="发布日期" disabled={readOnly} />
            </Field>
          </Fields>
        </Section>

        <Section title="平台安装包" desc={`每个平台上传一个 ZIP，单个文件最多 ${MAX_ASSET_BYTES / 1024 ** 2} MiB。${version.trim() ? "" : "请先填写版本号。"}`}>
          <AssetsEditor token={token} version={version} assets={assets} onAssets={(fn) => setAssets(fn)} onBusy={setUploading} readOnly={readOnly} />
        </Section>

        <Section title="更新公告">
          <NoticeEditor version={version} date={date} content={content} onChange={setContent} readOnly={readOnly} />
        </Section>
      </DetailLayout>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "publish" ? "发布版本" : "撤回版本"}
        body={
          confirm === "publish"
            ? `发布 ${existing} 后，符合平台的客户端将可检测并下载该版本。`
            : `撤回 ${existing} 后将停止继续分发，已安装客户端不会降级。`
        }
        confirmLabel={confirm === "publish" ? "确认发布" : "确认撤回"}
        danger={confirm === "withdraw"}
        busy={busy}
        onConfirm={() => void run()}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
