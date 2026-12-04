import { FormEvent, ReactNode, useEffect, useRef, useState } from "react";
import { IconClose } from "../icons";

/**
 * 统一确认弹窗：替换所有浏览器原生 confirm / prompt。
 *
 * 两种模式：
 *  - 普通确认：body 展示后果，点确认执行。
 *  - 输入确认（传入 requiredInput）：要求输入必须等于该值（如账号名）才能点确认，
 *    用于删除等不可逆操作，替代原来的 confirm + prompt 两步。
 */
export default function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  busy = false,
  requiredInput,
  inputLabel = "请输入下方内容以确认",
  inputPlaceholder = "",
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 危险操作：确认按钮用红色语义 */
  danger?: boolean;
  /** 保存中：禁用按钮，避免重复提交 */
  busy?: boolean;
  /** 输入确认模式：输入必须完全等于该值，否则确认按钮禁用 */
  requiredInput?: string;
  inputLabel?: string;
  inputPlaceholder?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const needsInput = requiredInput !== undefined;

  // 每次打开时清空输入，并聚焦
  useEffect(() => {
    if (open) {
      setValue("");
      const t = setTimeout(() => inputRef.current?.focus(), 30);
      return () => clearTimeout(t);
    }
  }, [open]);

  // Esc 取消
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!open) return null;

  const canConfirm = !busy && (!needsInput || value === requiredInput);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (canConfirm) onConfirm();
  };

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <form
        className="modal confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        onSubmit={submit}
      >
        <div className="confirm-head">
          <h3>{title}</h3>
          <button type="button" className="icon-btn" onClick={onCancel} aria-label="关闭">
            <IconClose />
          </button>
        </div>
        {body && <div className="confirm-body">{body}</div>}
        {needsInput && (
          <label className="confirm-input">
            {inputLabel}
            <input
              ref={inputRef}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={inputPlaceholder}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        )}
        <div className="confirm-actions">
          <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          <button type="submit" className={danger ? "danger" : ""} disabled={!canConfirm}>
            {busy ? "处理中…" : confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
