import { FormEvent, useState } from "react";
import { createOperator, type ControlPlaneNode } from "../../api";
import Modal from "../../components/Modal";
import NodeSelect from "../../components/NodeSelect";
import { message } from "../operatorShared";
import { USERNAME_RE } from "../../fieldLimits";

/** 账号名默认取域账号名，去掉 Linux 用户名不认的字符 */
export const suggestUsername = (ldapName: string) => ldapName.toLowerCase().replace(/[^a-z0-9_-]/g, "").replace(/^[^a-z_]+/, "");

/** 新建账号。成功后把一次性初始密码交给父组件弹出；服务端没返回密码时也要回调，让父组件提示去重置。
 *  传 ldap 时是给域账号开号：账号绑定该域账号，用域密码登录，不交付初始密码。 */
export default function CreateOperatorModal({
  token,
  nodes,
  ldap,
  onClose,
  onCreated,
}: {
  token: string;
  nodes: ControlPlaneNode[];
  ldap?: { ldap_username: string; display_name: string };
  onClose: () => void;
  onCreated: (result: { id?: string; username: string; password: string }) => void;
}) {
  const [username, setUsername] = useState(() => (ldap ? suggestUsername(ldap.ldap_username) : ""));
  const [nodeId, setNodeId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const usernameOk = USERNAME_RE.test(username.trim());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await createOperator(token, {
        username: username.trim(),
        node_id: nodeId,
        ...(ldap ? { ldap_username: ldap.ldap_username, display_name: ldap.display_name } : {}),
      });
      onCreated({
        id: created.operator?.id,
        username: created.operator?.username || username.trim(),
        password: created.password || created.initial_password || "",
      });
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title={ldap ? "为域账号开号" : "新建账号"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" form="create-operator-form" disabled={busy || !usernameOk || !nodeId}>
            {busy ? "创建中…" : ldap ? "开号" : "创建账号并生成密码"}
          </button>
        </>
      }
    >
      <form id="create-operator-form" onSubmit={submit}>
        {ldap && <p className="muted">使用域账号 <span className="mono">{ldap.ldap_username}</span>（{ldap.display_name}）的密码登录。</p>}
        <div className="form-section">
          <label>
            账号
            <input autoFocus value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="off" placeholder="alice" maxLength={64} />
          </label>
          {username.trim() && !usernameOk && <p className="err">账号只能用字母、数字和 . _ -，1 到 64 个字符</p>}
        </div>
        <div className="form-section">
          <NodeSelect nodes={nodes} value={nodeId} onChange={setNodeId} required />
        </div>
        {error && <p className="err">{error}</p>}
      </form>
    </Modal>
  );
}
