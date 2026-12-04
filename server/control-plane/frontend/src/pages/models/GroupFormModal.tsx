// 新建分组 / 改名与说明。新建时可以从已有分组复制模型绑定，省得一个个重勾。
import { FormEvent, useState } from "react";
import type { ModelGroup } from "../../api";
import Modal from "../../components/Modal";

export type GroupFormValue = { name: string; description: string; copyFromId: string };

export default function GroupFormModal({
  group,
  groups,
  busy,
  onSubmit,
  onClose,
}: {
  /** 有值 = 改名 / 改说明；无 = 新建 */
  group: ModelGroup | null;
  groups: ModelGroup[];
  busy: boolean;
  onSubmit: (value: GroupFormValue) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(group?.name || "");
  const [description, setDescription] = useState(group?.description || "");
  const [copyFromId, setCopyFromId] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) onSubmit({ name: name.trim(), description: description.trim(), copyFromId });
  };
  return (
    <Modal
      open
      title={group ? `重命名 / 改说明 · ${group.name}` : "新建模型分组"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose}>取消</button>
          <button type="submit" form="model-group-form" disabled={busy || !name.trim()}>{busy ? "保存中..." : group ? "保存" : "创建"}</button>
        </>
      }
    >
      <form id="model-group-form" onSubmit={submit}>
        <div className="row">
          <label className="flex-1">分组名<input autoFocus value={name} onChange={(event) => setName(event.target.value)} maxLength={128} /></label>
          <label className="flex-2">说明<input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="可留空" maxLength={512} /></label>
        </div>
        {!group && (
          <label className="block mt-12">
            从已有分组复制模型
            <select value={copyFromId} onChange={(event) => setCopyFromId(event.target.value)}>
              <option value="">不复制（新分组不放行任何模型，创建后在矩阵里勾选）</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
        )}
      </form>
    </Modal>
  );
}
