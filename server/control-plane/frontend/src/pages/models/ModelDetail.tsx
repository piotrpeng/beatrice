// 模型目录详情抽屉：一个模型的显示名、窗口、档位及来源、连接状态，以及设辅助 / 测试 / 编辑 / 删除覆盖。
import { enumLabel } from "../../labels";
import { MODEL_EFFORT_LABELS, type GlobalCatalogModel, type GlobalModelOverride } from "../../api";
import { Copyable, MoreMenu, Prop, PropGroup, Ring } from "../../components/ui";
import { fmt, fmtCost } from "../insights/format";
import { IconPlay } from "../../icons";
import { displayContextWindow, effortSourceBadge } from "./common";
import Drawer from "./Drawer";

export type ModelTestView = { ok: boolean; message: string; latencyMs?: number };

/** 目录条目 + 覆盖 → 展示用字段；列表和详情共用，口径一致。 */
export function modelView(model: GlobalCatalogModel, override: GlobalModelOverride | undefined, canEdit: boolean) {
  return {
    name: override?.display_name || model.display_name || model.name || model.id,
    window: displayContextWindow(model.id, override?.context_window || model.context_window),
    overridden: Boolean(canEdit && (model.override || (override && (override.display_name || override.context_window || override.manual || override.efforts?.length)))),
    oneshot: Boolean(override?.oneshot),
    manual: Boolean(override?.manual),
  };
}

export default function ModelDetail({
  model,
  override,
  canEdit,
  catalogSource,
  catalogNode,
  busy,
  testing,
  anyTesting,
  test,
  onTest,
  onToggleOneshot,
  onEdit,
  onDelete,
  onClose,
  usage,
}: {
  /** 近 7 天这个模型的用量和在本引擎里的占比；null = 没读到，undefined 的 tokens 表示没人用 */
  usage?: { tokens: number; cost: number; turns: number; share: number } | null;
  model: GlobalCatalogModel;
  override: GlobalModelOverride | undefined;
  canEdit: boolean;
  catalogSource?: string | null;
  catalogNode?: string;
  busy: boolean;
  testing: boolean;
  anyTesting: boolean;
  test?: ModelTestView;
  onTest: () => void;
  onToggleOneshot: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const v = modelView(model, override, canEdit);
  const efforts = model.efforts || [];
  const defaultEffort = model.default_effort || "";
  const source = model.effort_source;

  return (
    <Drawer
      onClose={onClose}
      title={
        <>
          {v.name}
          {v.oneshot && <span className="tag">辅助模型</span>}
          {v.manual && <span className="tag">手工添加</span>}
        </>
      }
      sub={<Copyable text={model.id} />}
    >
      <div className="mp-dactions">
        <button type="button" className="secondary sm" disabled={anyTesting} onClick={onTest} title="连接测试会产生少量真实 Token 消耗">
          <IconPlay />{testing ? "测试中…" : "测试连接"}
        </button>
        <button type="button" className="secondary sm" disabled={busy} onClick={onToggleOneshot}>
          {v.oneshot ? "取消辅助模型" : "设为辅助模型"}
        </button>
        {canEdit && <button type="button" className="secondary sm" disabled={busy} onClick={onEdit}>编辑覆盖</button>}
        {v.overridden && (
          <MoreMenu small items={[{ key: "delete", label: "删除覆盖", danger: true, disabled: busy, onClick: onDelete }]} />
        )}
      </div>

      <PropGroup title="基本信息">
        <Prop label="显示名">{v.name}</Prop>
        <Prop label="上下文窗口">{v.window?.toLocaleString() || "-"}</Prop>
        <Prop label="目录来源" hint={catalogNode ? `来自 ${catalogNode}` : undefined}>
          {v.overridden ? "手动配置" : catalogSource ? enumLabel(catalogSource) : "-"}
        </Prop>
      </PropGroup>

      {usage !== undefined && (
        <section className="prop-group md-use">
          <h3>近 7 天用量</h3>
          {usage === null ? (
            <p className="muted">用量读不到</p>
          ) : usage.tokens ? (
            <>
              <div className="md-use-top">
                <Ring value={usage.share} size={52} tone="info" label={`${Math.round(usage.share)}%`} />
                <span>占这个引擎近 7 天 Token 的 <b>{Math.round(usage.share)}%</b></span>
              </div>
              <div className="md-use-kv">
                <span><em>Token</em><b>{fmt(usage.tokens)}</b></span>
                <span><em>轮次</em><b>{usage.turns}</b></span>
                <span><em>费用</em><b>{fmtCost(usage.cost)}</b></span>
              </div>
            </>
          ) : (
            <p className="md-use-idle">近 7 天没人用这个模型</p>
          )}
        </section>
      )}

      <PropGroup title="推理档位">
        <Prop label="推理档位">
          {efforts.length ? (
            <span className="mp-chips">
              {efforts.map((effort) => (
                <span key={effort} className={`effort-chip${effort === defaultEffort ? " on" : ""}`} title={effort === defaultEffort ? "默认档" : undefined}>
                  {MODEL_EFFORT_LABELS[effort] || effort}
                </span>
              ))}
            </span>
          ) : (
            "-"
          )}
        </Prop>
        <Prop label="档位来源"><span className="mp-wrap">{effortSourceBadge(source)}</span></Prop>
      </PropGroup>

      <PropGroup title="连接">
        <Prop label="连接状态">
          {testing ? (
            <span className="badge warn">测试中</span>
          ) : test ? (
            <span className={test.ok ? "model-test-result ok" : "model-test-result err"}>
              <span className={`badge ${test.ok ? "ok" : "danger"}`}>{test.ok ? "成功" : "失败"}</span> {test.message}
              {test.latencyMs !== undefined && <span className="muted"> · {test.latencyMs} ms</span>}
            </span>
          ) : (
            <span className="faint">未测试</span>
          )}
        </Prop>
      </PropGroup>

      <div className="mp-dfoot">
        {source?.detail && <p className="mp-hint">{source.detail}</p>}
        <p className="mp-hint">辅助模型用于生成标题和摘要。</p>
        {!canEdit && <p className="mp-hint">当前引擎使用订阅认证，模型配置以官方目录为准，不能手工覆盖。</p>}
      </div>
    </Drawer>
  );
}
