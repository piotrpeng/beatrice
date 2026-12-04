import { useMemo, useState } from "react";
import { copyText } from "../copyText";
import "../styles/accounts.css";
import { IconCheck, IconCopy } from "../icons";

/**
 * 一次性登录信息弹窗：建号初始密码 / 重置密码共用。
 * 密码只在服务端响应里出现这一次，所以点遮罩、按 Esc 都不会关，只有点按钮才关。
 * 每一项都能单独复制，也能整段复制（服务器地址、账号、密码）转给用户。
 */
export default function PasswordModal({
  operator,
  password,
  serverUrl,
  onClose,
}: {
  operator: string;
  password: string;
  serverUrl?: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState("");
  const server = serverUrl ? serverUrl.replace(/\/+$/, "") : "";
  const fields = useMemo(
    () => [
      ...(server ? [{ key: "server", label: "服务器地址", value: server }] : []),
      { key: "user", label: "账号", value: operator },
      { key: "pw", label: "密码", value: password },
    ],
    [server, operator, password],
  );
  const all = fields.map((f) => `${f.label}：${f.value}`).join("\n");

  const copy = async (key: string, text: string) => {
    const ok = await copyText(text);
    setCopied(ok ? key : `${key}:failed`);
    setTimeout(() => setCopied(""), ok ? 1500 : 2500);
  };

  return (
    <div className="modal-backdrop">
      <div className="modal confirm-dialog" role="dialog" aria-modal="true" aria-label="发给用户的登录信息">
        <div className="confirm-head">
          <h3>发给用户的登录信息</h3>
        </div>
        <div className="confirm-body">密码只显示这一次，关掉就看不到了。请先复制，再点「我已保存」。</div>
        <div className="pw-rows">
          {fields.map((f) => (
            <div className="pw-row" key={f.key}>
              <span className="pw-l">{f.label}</span>
              <code className="pw-v mono">{f.value}</code>
              <button type="button" className="quiet sm" onClick={() => void copy(f.key, f.value)}>
                {copied === f.key ? <IconCheck /> : <IconCopy />}
                {copied === f.key ? "已复制" : copied === `${f.key}:failed` ? "失败，请手动选择" : "复制"}
              </button>
            </div>
          ))}
        </div>
        <pre className="mono pw-box">{all}</pre>
        <div className="confirm-actions">
          <button type="button" className="secondary" onClick={() => void copy("all", all)}>
            {copied === "all" ? <IconCheck /> : <IconCopy />}
            {copied === "all" ? "已复制" : copied === "all:failed" ? "复制失败，请手动选择" : "复制全部"}
          </button>
          <button type="button" onClick={onClose}>我已保存</button>
        </div>
      </div>
    </div>
  );
}
