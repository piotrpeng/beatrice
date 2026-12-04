import { useState } from "react";
import "../styles/nodes.css";
import { copyText } from "../copyText";
import { IconCheck, IconClose, IconCopy } from "../icons";

export default function NodeCredentialModal({
  credential,
  title,
  onClose,
}: {
  credential: string;
  title: string;
  onClose: () => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const copy = async () => {
    const ok = await copyText(credential);
    setCopyState(ok ? "copied" : "failed");
    setTimeout(() => setCopyState("idle"), ok ? 1500 : 2500);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
        <div className="confirm-head">
          <h3>{title}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>
        <p className="muted nd-cred-note">
          凭证只显示这一次，请立即复制到执行节点。
        </p>
        <pre className="mono nd-cred">{credential}</pre>
        <div className="confirm-actions">
          <button type="button" className="secondary" onClick={onClose}>我已保存</button>
          <button type="button" onClick={copy}>
            {copyState === "copied" ? <IconCheck /> : <IconCopy />}
            {copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败，请手动选择" : "复制凭证"}
          </button>
        </div>
      </div>
    </div>
  );
}
