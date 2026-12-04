// 管理一个分组的成员：勾选 = 挂到本组，取消 = 摘掉；已挂在别的分组的账号会被改挂过来。
import { AccountLabel, accountSearchText } from "../../components/AccountLabel";
import { useMemo, useState } from "react";
import type { ControlPlaneOperator, ModelGroup } from "../../api";
import Modal from "../../components/Modal";

export default function GroupMembersModal({
  group,
  operators,
  busy,
  onSave,
  onClose,
}: {
  group: ModelGroup;
  operators: ControlPlaneOperator[];
  busy: boolean;
  /** 返回需要改动的账号：挂进来的 / 摘掉的 */
  onSave: (add: ControlPlaneOperator[], remove: ControlPlaneOperator[]) => void;
  onClose: () => void;
}) {
  const initial = useMemo(() => new Set(operators.filter((op) => op.model_group_id === group.id).map((op) => op.id)), [operators, group.id]);
  const [picked, setPicked] = useState<Set<string>>(initial);
  const [query, setQuery] = useState("");
  const shown = operators.filter((op) => !query.trim() || accountSearchText(op).includes(query.trim().toLowerCase()));
  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const add = operators.filter((op) => picked.has(op.id) && !initial.has(op.id));
  const remove = operators.filter((op) => !picked.has(op.id) && initial.has(op.id));
  return (
    <Modal
      open
      title={`成员 · ${group.name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose}>取消</button>
          <button type="button" disabled={busy || (!add.length && !remove.length)} onClick={() => onSave(add, remove)}>
            {busy ? "保存中..." : add.length || remove.length ? `保存（+${add.length} / -${remove.length}）` : "保存成员"}
          </button>
        </>
      }
    >
      <p className="muted">已挂在别的分组的账号会被改挂过来；取消勾选的账号回到未挂组（按默认分组算）。</p>
      <input className="mp-members-search" aria-label="搜索账号" placeholder="搜索账号" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="model-group-picker">
        {shown.map((op) => {
          const other = op.model_group_id && op.model_group_id !== group.id ? op.model_group_name || op.model_group_id : "";
          return (
            <label key={op.id} className="checkbox-inline picker-row">
              <input type="checkbox" checked={picked.has(op.id)} onChange={() => toggle(op.id)} />
              <span>
                <AccountLabel op={op} />
                {op.kind === "ai" && <span className="muted picker-sub">数字员工</span>}
                {!op.active && <span className="muted picker-sub">已停用</span>}
                {other && <span className="muted picker-sub">现属 {other}</span>}
              </span>
            </label>
          );
        })}
        {!shown.length && <p className="muted">{operators.length ? "没有匹配的账号。" : "还没有账号。"}</p>}
      </div>
    </Modal>
  );
}
