// 账号归属：每个账号挂在哪个分组、能用多少模型。分组就地改（带撤销），可搜索 / 按组筛选。
import { AccountLabel, accountSearchText } from "../../components/AccountLabel";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { MODEL_ENGINE_LABELS, MODEL_ENGINES, type ControlPlaneOperator, type ModelGroup } from "../../api";
import { EmptyState, InlineSelect, Section } from "../../components/ui";
import { IconSearch } from "../../icons";

const NONE = "__none__";

export default function AccountGroups({
  operators,
  groups,
  defaultGroupId,
  loading,
  onAssign,
}: {
  operators: ControlPlaneOperator[];
  groups: ModelGroup[];
  defaultGroupId: string;
  loading: boolean;
  /** 改挂分组；groupId "" = 摘掉。抛错由 InlineSelect 提示。 */
  onAssign: (operator: ControlPlaneOperator, groupId: string) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const defaultGroup = groups.find((g) => g.id === defaultGroupId) || null;

  const effectiveOf = (op: ControlPlaneOperator) => (op.model_group_id ? groups.find((g) => g.id === op.model_group_id) || null : defaultGroup);
  const countsOf = (op: ControlPlaneOperator) => {
    const g = effectiveOf(op);
    return g ? MODEL_ENGINES.map((e) => `${MODEL_ENGINE_LABELS[e]} ${(g.model_ids?.[e] || []).length}`).join(" / ") : "全部模型";
  };
  const typeOf = (op: ControlPlaneOperator) => (op.kind === "ai" ? "数字员工" : "人");

  const shown = useMemo(() => {
    const k = query.trim().toLowerCase();
    return operators.filter((op) => {
      if (filter === NONE ? op.model_group_id : filter !== "all" && op.model_group_id !== filter) return false;
      return !k || accountSearchText(op).includes(k);
    });
  }, [operators, query, filter]);

  const options = [
    { value: "", label: defaultGroup ? `未挂组 · 按默认（${defaultGroup.name}）` : "未挂组 · 全部模型" },
    ...groups.map((g) => ({ value: g.id, label: g.name, hint: g.id === defaultGroupId ? "默认" : undefined })),
  ];

  return (
    <Section
      title="账号归属"
      flush
      className="mp-wrapHead"
      actions={
        <div className="mp-tools">
          <select aria-label="按分组筛选" value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="all">分组：全部</option>
            <option value={NONE}>未挂组</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          <label className="input">
            <IconSearch />
            <input aria-label="搜索账号" placeholder="搜索账号" value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
        </div>
      }
    >
      <table className="mp-t">
        <thead><tr><th>账号</th><th>类型</th><th>模型分组</th><th>实际可用模型</th></tr></thead>
        <tbody>
          {shown.map((op) => (
            <tr key={op.id}>
              <td>
                <Link className="link" to={`/operators/${encodeURIComponent(op.id)}`}><AccountLabel op={op} /></Link>
                {!op.active && <span className="tag">已停用</span>}
              </td>
              <td className="sub">{typeOf(op)}</td>
              <td>
                <InlineSelect value={op.model_group_id || ""} options={options} onChange={(v) => onAssign(op, v)} />
              </td>
              <td className="sub">{countsOf(op)}</td>
            </tr>
          ))}
          {!shown.length && <tr><td colSpan={4}><EmptyState loading={loading}>{operators.length ? "没有匹配的账号" : "还没有账号"}</EmptyState></td></tr>}
        </tbody>
      </table>
    </Section>
  );
}
