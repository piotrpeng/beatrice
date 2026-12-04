import { FormEvent, useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { useAuth } from "../auth";

export default function LoginPage() {
  const { token, login } = useAuth();
  const nav = useNavigate();
  const [val, setVal] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  if (token) return <Navigate to="/" replace />;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await login(val.trim());
      nav("/", { replace: true });
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-stage">
      <div className="login">
        <div className="login-brand">
          <img className="logo" src="/admin/favicon.svg" alt="" />
        </div>
        <h1>Kwork 管理端</h1>
        <form onSubmit={onSubmit}>
          <label>
            管理员令牌
            <input
              value={val}
              onChange={(e) => setVal(e.target.value)}
              placeholder="admin-…"
              autoFocus
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="submit">
            <button type="submit" disabled={busy || !val.trim()}>
              {busy ? "验证中…" : "登录"}
            </button>
          </div>
          {err && (
            <p className="err mt-12">
              {err}
            </p>
          )}
        </form>
      </div>
    </div>
  );
}
