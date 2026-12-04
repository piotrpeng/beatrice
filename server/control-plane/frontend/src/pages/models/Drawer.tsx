// 右侧滑出抽屉：遮罩点击 / Esc / 右上 × 关闭。上层有弹窗（.modal-backdrop）时 Esc 留给弹窗，不关抽屉。
import { ReactNode, useEffect, useRef } from "react";
import { IconClose } from "../../icons";

export default function Drawer({ title, sub, onClose, children }: { title: ReactNode; sub?: ReactNode; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    panel.current?.focus();
    // 捕获阶段先于弹窗自己的 Esc 监听执行，此时弹窗还在 DOM 里
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".modal-backdrop, .more-menu")) close.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <>
      <div className="mp-drawer-mask" onClick={onClose} />
      <aside ref={panel} className="mp-drawer" role="dialog" aria-modal="true" tabIndex={-1}>
        <div className="mp-drawer-head">
          <div className="mp-drawer-title">
            <h2>{title}</h2>
            {sub}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>
        <div className="mp-drawer-body">{children}</div>
      </aside>
    </>
  );
}
