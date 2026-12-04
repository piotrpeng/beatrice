// 自定义额度：下拉里选「跟随默认 / 不限」直接保存，选「自定义」才进这个框填数。
import { FormEvent, useState } from "react";
import Modal from "../../components/Modal";
import type { QuotaKind } from "./types";

const COPY = {
  token: { title: "自定义 5 小时 Token 额度", label: "每档上限（百万 Token）", step: "0.1", min: "0.1" },
  workspace: { title: "自定义磁盘配额", label: "配额（MB）", step: "1", min: "1" },
} as const;

export default function QuotaModal({
  kind,
  initial,
  busy,
  onClose,
  onSubmit,
}: {
  kind: QuotaKind;
  /** 当前自定义值（百万 Token / MB），没有则空 */
  initial: number | null;
  busy: boolean;
  onClose: () => void;
  onSubmit: (value: number) => void;
}) {
  const copy = COPY[kind];
  const [value, setValue] = useState(initial ? String(initial) : "");
  const valid = Number(value) > 0;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (valid) onSubmit(Number(value));
  };
  return (
    <Modal
      open
      title={copy.title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose}>取消</button>
          <button type="submit" form="acc-quota-form" disabled={busy || !valid}>保存</button>
        </>
      }
    >
      <form id="acc-quota-form" onSubmit={submit}>
        <label>
          {copy.label}
          <input autoFocus type="number" min={copy.min} step={copy.step} value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
      </form>
    </Modal>
  );
}
