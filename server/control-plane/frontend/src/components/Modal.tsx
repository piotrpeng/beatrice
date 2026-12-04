import { ReactNode, useEffect } from "react";
import { IconClose } from "../icons";

/**
 * 通用表单弹窗壳：新建/创建类操作用「按钮 + 弹窗」，不在页面里嵌表单。
 *
 * footer 里的提交按钮用 HTML `form` 属性关联 children 里的 <form>（见各页面用法），
 * 弹窗内输入框回车也能触发表单提交。Esc / 点遮罩 / 右上角关闭。
 */
export default function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  wide = false,
  className = "",
}: {
  open: boolean;
  title: ReactNode;
  className?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** 放表格的弹窗用宽版 */
  wide?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`modal form-modal${wide ? " wide" : ""} ${className}`}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-head">
          <h3>{title}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>
        <div className="form-modal-body">{children}</div>
        {footer && <div className="confirm-actions">{footer}</div>}
      </div>
    </div>
  );
}
