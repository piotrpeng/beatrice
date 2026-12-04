// 模型分组：权限矩阵（行 = 当前引擎的模型，列 = 分组），勾一下立即保存并可撤销；
// 下方是账号归属表。分组的模型绑定按引擎各一份，保存时两个引擎的列表一起发（整体替换）。
import { useCallback, useEffect, useRef, useState } from "react";
import { accountText } from "../components/AccountLabel";
import {
  createModelGroup,
  deleteModelGroup,
  listModelGroups,
  listOperators,
  MODEL_ENGINE_LABELS,
  MODEL_ENGINES,
  setDefaultModelGroup,
  setOperatorModelGroup,
  updateModelGroup,
  type ControlPlaneOperator,
  type ModelEngine,
  type ModelGroup,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { EmptyState, ErrorBar, MoreMenu, PageBody, PageHeader, Ring, Section, Segmented, toast, usePersistedState } from "../components/ui";
import { IconPlus, IconRefresh } from "../icons";
import AccountGroups from "./models/AccountGroups";
import GroupFormModal, { type GroupFormValue } from "./models/GroupFormModal";
import GroupMembersModal from "./models/GroupMembersModal";
import { engineCandidateIds, engineCatalogMeta, engineHasCatalog, engineOverrides, errorMessage, notifyErr, notifyOk, savedAuthModes, useControlSettings } from "./models/common";

type Bindings = Partial<Record<ModelEngine, string[]>>;
/** 两个引擎的绑定都带上（空列表也发），整体替换才不会误清另一个引擎。 */
const fullBindings = (ids: Bindings): Record<ModelEngine, string[]> => ({ claude: ids.claude || [], codex: ids.codex || [] });

export default function ModelGroupsPage() {
  const { token } = useAuth();
  const { settings, reload: reloadSettings } = useControlSettings(token);
  const [savedEngine, setEngine] = usePersistedState<ModelEngine>("groups-engine", "claude");
  const engine: ModelEngine = MODEL_ENGINES.includes(savedEngine) ? savedEngine : "claude";
  const label = MODEL_ENGINE_LABELS[engine];

  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [defaultGroupId, setDefaultGroupId] = useState("");
  const [operators, setOperators] = useState<ControlPlaneOperator[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [formFor, setFormFor] = useState<ModelGroup | "new" | null>(null);
  const [membersFor, setMembersFor] = useState<ModelGroup | null>(null);
  const [deleting, setDeleting] = useState<ModelGroup | null>(null);
  // 同一个分组同时只允许一次保存在途：整体替换，并发会互相覆盖。
  const saving = useRef(new Set<string>());
  const [savingIds, setSavingIds] = useState<string[]>([]);
  const groupsRef = useRef<ModelGroup[]>([]);
  groupsRef.current = groups;

  const apply = (result: { groups?: ModelGroup[]; default_group_id?: string | null }) => {
    setGroups(result.groups || []);
    setDefaultGroupId(result.default_group_id || "");
  };

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const [g, o] = await Promise.all([listModelGroups(token), listOperators(token)]);
      apply(g);
      setOperators(o);
      setError("");
    } catch (e) {
      setError(`模型分组读取失败：admin_model_group_list · ${errorMessage(e)}`);
    } finally {
      setLoaded(true);
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);

  const refreshAll = () => void Promise.all([load(), reloadSettings()]);

  // ── 矩阵的行：当期目录 + 手工项 + 已绑定但不在目录里的 id（标已下架 / 目录不可用）
  const candidates = engineCandidateIds(settings, engine);
  const candidateSet = new Set(candidates);
  const boundOutside = Array.from(new Set(groups.flatMap((g) => g.model_ids?.[engine] || []))).filter((id) => !candidateSet.has(id));
  const rows = [...candidates, ...boundOutside].sort();
  const overrides = engineOverrides(settings, engine);
  const meta = engineCatalogMeta(settings, engine);
  const trustworthy = engineHasCatalog(settings, savedAuthModes(settings)[engine], engine) && !meta.stale && !meta.last_error;
  const missingLabel = trustworthy ? "已下架" : "目录不可用";

  /** 把某个分组的绑定整体改成 next，乐观更新；失败回读。返回是否成功。 */
  const writeBindings = async (group: ModelGroup, next: Bindings): Promise<boolean> => {
    if (!token || saving.current.has(group.id)) return false;
    saving.current.add(group.id);
    setSavingIds(Array.from(saving.current));
    setGroups((cur) => cur.map((g) => (g.id === group.id ? { ...g, model_ids: next } : g)));
    try {
      apply(await updateModelGroup(token, group.id, { models: fullBindings(next) }));
      return true;
    } catch (e) {
      notifyErr(`未能保存「${group.name}」的模型权限。${errorMessage(e)}`);
      await load();
      return false;
    } finally {
      saving.current.delete(group.id);
      setSavingIds(Array.from(saving.current));
    }
  };

  /** 对当前引擎改一个分组的模型列表，toast 带撤销。 */
  const changeEngineList = async (group: ModelGroup, nextList: string[], text: string) => {
    const prev: Bindings = { ...(group.model_ids || {}) };
    const next: Bindings = { ...prev, [engine]: nextList };
    if (!(await writeBindings(group, next))) return;
    toast(text, {
      undo: () => {
        const current = groupsRef.current.find((g) => g.id === group.id);
        if (current) void writeBindings(current, { ...(current.model_ids || {}), [engine]: prev[engine] || [] });
      },
    });
  };

  const toggleCell = (group: ModelGroup, id: string, on: boolean) => {
    const list = group.model_ids?.[engine] || [];
    const name = overrides[id]?.display_name || id;
    void changeEngineList(
      group,
      on ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id),
      on ? `分组 ${group.name} 已放行 ${name}（${label}）` : `分组 ${group.name} 已不再放行 ${name}（${label}）`,
    );
  };

  // ── 分组操作
  const submitForm = async (value: GroupFormValue) => {
    if (!token) return;
    setBusy(true);
    try {
      if (formFor && formFor !== "new") {
        apply(await updateModelGroup(token, formFor.id, { name: value.name, description: value.description || null }));
        notifyOk(`分组 ${value.name} 已保存`);
      } else {
        const source = groups.find((g) => g.id === value.copyFromId);
        const models = source ? fullBindings(source.model_ids || {}) : undefined;
        apply(await createModelGroup(token, { name: value.name, description: value.description || null, ...(models ? { models } : {}) }));
        notifyOk(source ? `分组 ${value.name} 已创建，模型复制自 ${source.name}` : `分组 ${value.name} 已创建，到矩阵里勾选要放行的模型`);
      }
      setFormFor(null);
    } catch (e) {
      notifyErr(`分组保存失败：${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const changeDefault = async (groupId: string) => {
    if (!token) return;
    const prevId = defaultGroupId;
    try {
      apply(await setDefaultModelGroup(token, groupId));
      toast(groupId ? "默认分组已更新" : "已取消默认分组，没挂组的账号回到全部模型", { undo: () => void changeDefault(prevId) });
    } catch (e) {
      notifyErr(`默认分组保存失败：admin_model_group_set_default · ${errorMessage(e)}`);
    }
  };

  const removeGroup = async (group: ModelGroup) => {
    if (!token) return;
    setBusy(true);
    try {
      apply(await deleteModelGroup(token, group.id));
      notifyOk(`分组 ${group.name} 已删除，原先挂在它上面的账号回到全放行`);
      setDeleting(null);
      setOperators(await listOperators(token));
    } catch (e) {
      notifyErr(`分组删除失败：admin_model_group_delete · ${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const saveMembers = async (group: ModelGroup, add: ControlPlaneOperator[], remove: ControlPlaneOperator[]) => {
    if (!token) return;
    setBusy(true);
    try {
      for (const op of add) await setOperatorModelGroup(token, op.id, group.id);
      for (const op of remove) await setOperatorModelGroup(token, op.id, null);
      setMembersFor(null);
      notifyOk(add.length + remove.length ? `分组 ${group.name} 的成员已更新（${add.length + remove.length} 个账号）` : "成员没有变化");
    } catch (e) {
      notifyErr(`成员保存失败：admin_operator_set_model_group · ${errorMessage(e)}`);
    } finally {
      await load();
      setBusy(false);
    }
  };

  const assign = async (op: ControlPlaneOperator, groupId: string) => {
    if (!token) return;
    const prev = op.model_group_id || "";
    await setOperatorModelGroup(token, op.id, groupId || null);
    await load();
    const name = groups.find((g) => g.id === groupId)?.name;
    toast(groupId ? `${accountText(op)} 已挂到 ${name}` : `${accountText(op)} 已摘掉分组`, {
      undo: () => void setOperatorModelGroup(token, op.id, prev || null).then(load).catch((e) => notifyErr(`撤销失败：${errorMessage(e)}`)),
    });
  };

  const hasDefault = groups.some((g) => g.id === defaultGroupId);

  return (
    <>
      <PageHeader
        title="模型分组"
        count={groups.length || undefined}
        desc={
          hasDefault ? (
            <>没挂组的账号按默认分组算。</>
          ) : (
            <b>未设默认分组，未分组的账号可使用全部模型。</b>
          )
        }
        actions={
          <>
            <Segmented options={MODEL_ENGINES.map((e) => ({ value: e, label: MODEL_ENGINE_LABELS[e] }))} value={engine} onChange={setEngine} />
            <button type="button" className="secondary" onClick={refreshAll}><IconRefresh />刷新</button>
            <button type="button" onClick={() => setFormFor("new")}><IconPlus />新建分组</button>
          </>
        }
      />
      <PageBody>
        {error && <ErrorBar onRetry={refreshAll}>{error}</ErrorBar>}

        {groups.length > 0 && (
          <div className="mg-cards">
            {groups.map((g) => {
              const n = (g.model_ids?.[engine] || []).length;
              const pct = rows.length ? (n / rows.length) * 100 : 0;
              return (
                <button type="button" key={g.id} className={`mg-card${g.id === defaultGroupId ? " def" : ""}`} onClick={() => setMembersFor(g)} title="查看 / 管理成员">
                  <span className="mg-top">
                    <b>{g.name}</b>
                    {g.id === defaultGroupId && <span className="badge info">默认</span>}
                  </span>
                  <span className="mg-body">
                    <Ring value={pct} size={44} tone={pct >= 100 ? "ok" : pct ? "info" : "off"} label={`${n}/${rows.length}`} />
                    <span className="mg-facts">
                      <span><em>{label} 能用</em><b>{rows.length ? `${Math.round(pct)}%` : "—"}</b></span>
                      <span><em>挂在这组</em><b>{g.user_count ?? 0} 人</b></span>
                    </span>
                  </span>
                  <span className="mg-engines">
                    {MODEL_ENGINES.map((e) => <span key={e}>{MODEL_ENGINE_LABELS[e]} {(g.model_ids?.[e] || []).length} 个</span>)}
                  </span>
                  {g.description && <span className="mg-desc">{g.description}</span>}
                </button>
              );
            })}
          </div>
        )}

        <Section title="授权矩阵" desc="更改授权立即生效，可撤销" flush>
            <div className="mp-matrix-wrap">
              <table className="mp-matrix mp-t">
                <thead>
                  <tr>
                    <th className="mp-mcol-model">模型</th>
                    {groups.map((g) => (
                      <th key={g.id} className="mp-mcol">
                        <div className="mp-mhead">
                          <div className="mp-mname" title={g.description || undefined}>
                            <b>{g.name}</b>
                            <span>{g.id === defaultGroupId && "默认 · "}{g.user_count ?? 0} 人 · {(g.model_ids?.[engine] || []).length} 个模型</span>
                          </div>
                          <MoreMenu
                            small
                            label={`分组 ${g.name} 的操作`}
                            items={[
                              { key: "rename", label: "重命名 / 改说明", onClick: () => setFormFor(g) },
                              { key: "members", label: "查看 / 管理成员", onClick: () => setMembersFor(g) },
                              g.id === defaultGroupId
                                ? { key: "default", label: "取消默认分组", onClick: () => void changeDefault("") }
                                : { key: "default", label: "设为默认分组", onClick: () => void changeDefault(g.id) },
                              { key: "all", label: `全部允许（${label}）`, divider: true, disabled: !rows.length, onClick: () => void changeEngineList(g, rows, `分组 ${g.name} 已放行全部 ${label} 模型`) },
                              { key: "none", label: `全部取消（${label}）`, onClick: () => void changeEngineList(g, [], `分组 ${g.name} 已取消全部 ${label} 模型`) },
                              { key: "delete", label: "删除分组", danger: true, divider: true, onClick: () => setDeleting(g) },
                            ]}
                          />
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((id) => {
                    const name = overrides[id]?.display_name;
                    return (
                      <tr key={id}>
                        <td className="mp-mcol-model">
                          <span className="mp-mid">{name || id}</span>
                          {name && name !== id && <span className="mono mp-msub">{id}</span>}
                          {!candidateSet.has(id) && <span className="tag">{missingLabel}</span>}
                        </td>
                        {groups.map((g) => (
                          <td key={g.id} className="mp-mcell">
                            <input
                              type="checkbox"
                              aria-label={`${g.name} 放行 ${id}`}
                              checked={(g.model_ids?.[engine] || []).includes(id)}
                              disabled={savingIds.includes(g.id)}
                              onChange={(event) => toggleCell(g, id, event.target.checked)}
                            />
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                  {(!rows.length || !groups.length) && (
                    <tr>
                      <td colSpan={groups.length + 1}>
                        <EmptyState loading={!loaded || settings === null}>
                          {!groups.length ? "还没有模型分组" : `目录中没有 ${label} 模型，请到「模型目录」刷新。`}
                        </EmptyState>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {boundOutside.length > 0 && (
              <p className="mp-hint mp-foot">
                {trustworthy ? "标「已下架」的模型上游已经没有，取消勾选即可移除。" : "上游目录没读到，无法判断标「目录不可用」的模型是否已下架；它们的勾选会原样保留。"}
              </p>
            )}
        </Section>

        <AccountGroups operators={operators} groups={groups} defaultGroupId={defaultGroupId} loading={!loaded} onAssign={assign} />
      </PageBody>

      {formFor && <GroupFormModal group={formFor === "new" ? null : formFor} groups={groups} busy={busy} onSubmit={(v) => void submitForm(v)} onClose={() => setFormFor(null)} />}
      {membersFor && <GroupMembersModal group={membersFor} operators={operators} busy={busy} onSave={(a, r) => void saveMembers(membersFor, a, r)} onClose={() => setMembersFor(null)} />}
      <ConfirmDialog
        open={deleting !== null}
        title={`删除分组 ${deleting?.name || ""}？`}
        body={<p className="muted">挂在这个分组上的 {deleting?.user_count ?? 0} 个账号会回到未挂组状态（有默认分组按默认算，否则全放行）。</p>}
        confirmLabel="删除分组"
        danger
        busy={busy}
        onConfirm={() => deleting && void removeGroup(deleting)}
        onCancel={() => setDeleting(null)}
      />
    </>
  );
}
