// 「规则」页签：清理规则的增删改、启停、手动运行。规则 = 清谁 + 清什么 + 什么时候自动清。
// 触发：每天几点（北京时间）/ 节点磁盘超过百分之几 / 账号配额超过百分之几；阈值触发同一节点 / 账号 6 小时内只来一次。
import { FormEvent, useState } from "react";
import { spaceApi, type ControlPlaneNode, type ControlPlaneOperator, type SpaceCatalogItem, type SpaceRule } from "../../api";
import { accountName } from "../../components/AccountLabel";
import ConfirmDialog from "../../components/ConfirmDialog";
import Modal from "../../components/Modal";
import { LIMITS } from "../../fieldLimits";
import { EmptyState, ErrorBar, Section, Switch, toast } from "../../components/ui";
import { defaultItems, errorText, groupedCatalog, TRIGGER_LABEL } from "./shared";

function triggerText(rule: SpaceRule): string {
  const t = rule.trigger;
  return t.kind === "daily" ? `每天 ${t.hour}:00` : `${TRIGGER_LABEL[t.kind]} ${t.percent}%`;
}

export default function RulesTab({
  token,
  rules,
  catalog,
  operators,
  nodes,
  onSaved,
  onRan,
}: {
  token: string;
  rules: SpaceRule[];
  catalog: SpaceCatalogItem[];
  operators: ControlPlaneOperator[];
  nodes: ControlPlaneNode[];
  onSaved: (rules: SpaceRule[]) => void;
  onRan: (orderId: string) => void;
}) {
  const [editing, setEditing] = useState<SpaceRule | null>(null);
  const [deleting, setDeleting] = useState<SpaceRule | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const byId = new Map(operators.map((op) => [op.id, op]));
  const nameOf = (id: string) => { const op = byId.get(id); return op ? accountName(op) : id; };
  const itemLabel = (key: string) => catalog.find((c) => c.key === key)?.label || key;

  const save = async (next: SpaceRule[], ok: string) => {
    setBusy(true);
    setError("");
    try {
      onSaved((await spaceApi.saveRules(token, next)).rules);
      toast(ok);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const run = async (rule: SpaceRule) => {
    setBusy(true);
    try {
      const order = await spaceApi.runRule(token, rule.id);
      toast(`已按「${rule.name}」发起清理：${order.targets.length} 个账号`);
      onRan(order.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const blank = (): SpaceRule => ({
    id: `rule-${Date.now().toString(36)}`, name: "", enabled: true, trigger: { kind: "daily", hour: 3 },
    scope: {}, exclude_user_ids: [], items: defaultItems(catalog),
  });

  return (
    <>
      {error && <ErrorBar>{error}</ErrorBar>}
      <Section
        title="清理规则"
        plain
        actions={<button type="button" disabled={busy} onClick={() => setEditing(blank())}>新建规则</button>}
      >
        {rules.length > 0 && <p className="resource-warning">运行规则会永久删除匹配的文件。</p>}
        <div className="ltable">
          <table className="mp-t">
            <thead><tr><th>启用</th><th>名称</th><th title="启用的规则每 5 分钟检查一次触发条件">触发条件</th><th>清谁</th><th>清什么</th><th /></tr></thead>
            <tbody>
              {rules.map((rule) => (
                <tr key={rule.id}>
                  <td><Switch checked={rule.enabled} disabled={busy} label={`启用 ${rule.name}`}
                    onChange={(v) => void save(rules.map((r) => (r.id === rule.id ? { ...r, enabled: v } : r)), v ? "已启用" : "已停用")} /></td>
                  <td>{rule.name}</td>
                  <td>{triggerText(rule)}</td>
                  <td className="muted">
                    {rule.scope.user_ids?.length ? rule.scope.user_ids.map(nameOf).join("、") : rule.scope.node_ids?.length ? `节点 ${rule.scope.node_ids.map((id) => nodes.find((n) => n.id === id)?.name || id).join("、")}` : "全部账号"}
                    {rule.scope.kind && `（只${rule.scope.kind === "ai" ? "数字员工" : "真人"}）`}
                    {rule.exclude_user_ids.length > 0 && ` · 豁免 ${rule.exclude_user_ids.map(nameOf).join("、")}`}
                  </td>
                  <td className="muted">{Object.keys(rule.items).map(itemLabel).join("、")}</td>
                  <td className="r">
                    <button type="button" className="secondary sm" disabled={busy} onClick={() => void run(rule)}>立即运行</button>{" "}
                    <button type="button" className="secondary sm" disabled={busy} onClick={() => setEditing(rule)}>编辑</button>{" "}
                    <button type="button" className="quiet sm" disabled={busy} onClick={() => setDeleting(rule)}>删除</button>
                  </td>
                </tr>
              ))}
              {!rules.length && <tr><td colSpan={7}><EmptyState>没有清理规则，不会自动清理</EmptyState></td></tr>}
            </tbody>
          </table>
        </div>
      </Section>
      {editing && (
        <RuleModal
          rule={editing}
          isNew={!rules.some((r) => r.id === editing.id)}
          catalog={catalog}
          operators={operators}
          nodes={nodes}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={async (rule) => {
            const exists = rules.some((r) => r.id === rule.id);
            if (await save(exists ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule], "规则已保存")) setEditing(null);
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        title={`删除规则「${deleting?.name}」？`}
        body="已经发起的清理单不受影响。"
        confirmLabel="删除"
        danger
        busy={busy}
        onConfirm={() => { const target = deleting; setDeleting(null); if (target) void save(rules.filter((r) => r.id !== target.id), "规则已删除"); }}
        onCancel={() => setDeleting(null)}
      />
    </>
  );
}

function AccountPicker({ label, value, operators, onChange }: { label: string; value: string[]; operators: ControlPlaneOperator[]; onChange: (v: string[]) => void }) {
  const [q, setQ] = useState("");
  const shown = operators.filter((op) => !q || accountName(op).toLowerCase().includes(q.toLowerCase())).slice(0, 200);
  return (
    <fieldset className="space-picker">
      <legend>{label}{value.length > 0 && <span className="muted">（已选 {value.length}）</span>}</legend>
      <input placeholder="搜索账号" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="space-picker-list">
        {shown.map((op) => (
          <label key={op.id}>
            <input type="checkbox" checked={value.includes(op.id)} onChange={() => onChange(value.includes(op.id) ? value.filter((v) => v !== op.id) : [...value, op.id])} />
            <span>{accountName(op)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function RuleModal({
  rule,
  isNew,
  catalog,
  operators,
  nodes,
  busy,
  onClose,
  onSave,
}: {
  rule: SpaceRule;
  isNew: boolean;
  catalog: SpaceCatalogItem[];
  operators: ControlPlaneOperator[];
  nodes: ControlPlaneNode[];
  busy: boolean;
  onClose: () => void;
  onSave: (rule: SpaceRule) => Promise<void>;
}) {
  const [draft, setDraft] = useState<SpaceRule>(rule);
  const set = (patch: Partial<SpaceRule>) => setDraft((cur) => ({ ...cur, ...patch }));
  const t = draft.trigger;
  const submit = (e: FormEvent) => { e.preventDefault(); void onSave(draft); };
  const toggleItem = (item: SpaceCatalogItem) => {
    const items = { ...draft.items };
    if (items[item.key]) delete items[item.key];
    else items[item.key] = item.days == null ? {} : { days: item.days };
    set({ items });
  };
  const ready = draft.name.trim() && Object.keys(draft.items).length > 0;
  return (
    <Modal
      open
      title={isNew ? "新建清理规则" : `编辑「${rule.name}」`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose}>取消</button>
          <button type="submit" form="space-rule-form" disabled={busy || !ready}>保存</button>
        </>
      }
    >
      <form id="space-rule-form" className="space-rule-form" onSubmit={submit}>
        <label>名称<input value={draft.name} maxLength={LIMITS.cleanupRuleName} onChange={(e) => set({ name: e.target.value })} placeholder="比如：每天凌晨清临时文件" /></label>
        <label>什么时候
          <span className="space-row">
            <select value={t.kind} onChange={(e) => set({ trigger: e.target.value === "daily" ? { kind: "daily", hour: 3 } : { kind: e.target.value as "node_disk" | "user_quota", percent: 85 } })}>
              {Object.entries(TRIGGER_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            {t.kind === "daily" ? (
              <select value={t.hour} onChange={(e) => set({ trigger: { kind: "daily", hour: Number(e.target.value) } })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{h}:00（北京时间）</option>)}
              </select>
            ) : (
              <span className="space-num"><input inputMode="numeric" value={t.percent} onChange={(e) => set({ trigger: { kind: t.kind, percent: Math.min(100, Math.max(1, Number(e.target.value.replace(/\D/g, "")) || 1)) } })} />%</span>
            )}
          </span>
        </label>
        <label>节点范围
          <select value={draft.scope.node_ids?.[0] || ""} onChange={(e) => set({ scope: { ...draft.scope, node_ids: e.target.value ? [e.target.value] : undefined } })}>
            <option value="">全部节点</option>
            {nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
          </select>
        </label>
        <label>账号种类
          <select value={draft.scope.kind || ""} onChange={(e) => set({ scope: { ...draft.scope, kind: (e.target.value || undefined) as "human" | "ai" | undefined } })}>
            <option value="">真人和数字员工</option><option value="human">只清真人</option><option value="ai">只清数字员工</option>
          </select>
        </label>
        <AccountPicker label="只清这些账号（不选 = 范围内全部）" value={draft.scope.user_ids || []} operators={operators}
          onChange={(v) => set({ scope: { ...draft.scope, user_ids: v.length ? v : undefined } })} />
        <AccountPicker label="豁免这些账号" value={draft.exclude_user_ids} operators={operators} onChange={(v) => set({ exclude_user_ids: v })} />
        <fieldset className="space-picker">
          <legend>清什么</legend>
          {groupedCatalog(catalog).map(([group, list]) => (
            <div key={group}>
              <b className="muted">{group}</b>
              {list.map((item) => (
                <label key={item.key} className="space-item">
                  <input type="checkbox" checked={!!draft.items[item.key]} onChange={() => toggleItem(item)} />
                  <span>{item.label}</span>
                  {item.days != null && draft.items[item.key] && (
                    <span className="space-num"><input inputMode="numeric" value={draft.items[item.key].days ?? ""}
                      onChange={(e) => set({ items: { ...draft.items, [item.key]: { days: Math.max(1, Number(e.target.value.replace(/\D/g, "")) || 1) } } })} />天没改过</span>
                  )}
                </label>
              ))}
            </div>
          ))}
        </fieldset>
        <label className="space-item"><input type="checkbox" checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} /><span>启用</span></label>
        {draft.enabled && <p className="resource-warning">保存后，满足条件时会自动永久删除匹配的文件。</p>}
      </form>
    </Modal>
  );
}
