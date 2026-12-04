import { useAdminEvents } from "../../adminEvents";
import { Link } from "react-router-dom";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { getNodeDeployment, nodeInstallAction, startNodeInstall, type NodeDeploymentOverview, type NodeInstallJob } from "../../api";
import Modal from "../../components/Modal";
import { ErrorBar, RelTime, Section, StatusDot } from "../../components/ui";
import { message } from "./shared";
import "../../styles/node-deployment.css";

const STEPS = [["connect", "连接"], ["inspect", "检查"], ["runtime", "安装"], ["register", "上线"]];
const INSTALL_STEPS = ["runtime", "image", "database", "configure", "start"];
const STOPPABLE = ["queued", "running", "waiting_fingerprint", "waiting_confirm", "awaiting_auth"];
const STATUS: Record<string, string> = {queued: "排队中", running: "执行中", waiting_fingerprint: "确认主机指纹", waiting_confirm: "确认安装", awaiting_auth: "检查引擎", succeeded: "部署完成", failed: "未完成", stopped: "已停止", cleaned: "已清理"};
const TITLES = {install: "通过 SSH 添加节点", adopt: "接管已有节点", reinstall: "重装节点"};
const EMPTY = {target: "", port: 22, password: "", private_key: "", passphrase: "", sudo_password: ""};

export type DeploymentTarget = {mode: "install"} | {mode: "adopt" | "reinstall"; nodeId: string; name: string};

function stepGroup(step: string) {
  if (INSTALL_STEPS.includes(step)) return "runtime";
  return ["engines", "complete"].includes(step) ? "register" : step;
}

export default function NodeDeployment({token, target, list, onClose, onChange}: {
  token: string; target: DeploymentTarget | null; list: boolean; onClose: () => void; onChange: () => void;
}) {
  const [overview, setOverview] = useState<NodeDeploymentOverview | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [auth, setAuth] = useState("password");
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [code, setCode] = useState("");
  const [cleanup, setCleanup] = useState(false);
  const [editingConnection, setEditingConnection] = useState(false);
  const [connection, setConnection] = useState({password: "", private_key: "", passphrase: "", sudo_password: ""});
  const load = useCallback(async () => {
    try { setOverview(await getNodeDeployment(token)); } catch (reason) { setError(message(reason)); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);
  useAdminEvents(token, (topic) => topic === "node-deployments" || topic === "node-upgrades", () => void load());
  useEffect(() => { setConfirmed(false); setCode(""); setCleanup(false); setEditingConnection(false); setConnection({password: "", private_key: "", passphrase: "", sudo_password: ""}); }, [selected, overview?.jobs.find(j => j.id === selected)?.status]);
  const job = overview?.jobs.find(j => j.id === selected);
  const currentStep = Math.max(0, STEPS.findIndex(([step]) => step === stepGroup(job?.step || "connect")));
  const needsSetup = target?.mode !== "adopt" && !overview?.configured;
  const needsImage = target?.mode !== "adopt" && !overview?.image_ready;
  const readyToConnect = overview?.executor_online && !needsSetup && !needsImage;
  const nonRoot = form.target.includes("@") && !form.target.startsWith("root@");
  const closeCreate = () => {
    setPasswordVisible(false);
    setAuth("password");
    setForm(EMPTY);
    setError("");
    onClose();
  };
  const action = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await fn(); await load(); onChange(); } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };
  const operate = (name: string, values: Record<string, unknown> = {}) => action(async () => { if (job) await nodeInstallAction(token, job.id, name, values); });
  const create = (event: FormEvent) => {
    event.preventDefault();
    if (!target || !readyToConnect) return;
    const address = /^([^@\s]+)@([^@\s]+)$/.exec(form.target.trim());
    if (!address) { setError("请输入账号@主机，例如 root@node.example.com"); return; }
    const [, username, enteredHost] = address;
    const host = enteredHost.replace(/^\[([^\]]+)\]$/, "$1");
    void action(async () => {
      const created = await startNodeInstall(token, {
        mode: target.mode, node_id: "nodeId" in target ? target.nodeId : undefined,
        username, host, port: form.port,
        password: auth === "password" ? form.password : "",
        private_key: auth === "key" ? form.private_key : "",
        passphrase: auth === "key" ? form.passphrase : "", sudo_password: form.sudo_password,
      });
      setOverview(current => current && {...current, jobs: [created, ...current.jobs.filter(item => item.id !== created.id)]});
      closeCreate(); setSelected(created.id);
    });
  };
  const field = (key: keyof typeof EMPTY, label: string, props: Record<string, unknown> = {}) => <label>{label}<input value={form[key]} onChange={e => setForm({...form, [key]: key === "port" ? Number(e.target.value) : e.target.value})} {...props} /></label>;
  return <>
    {list && !!overview?.jobs.length && <Section title="部署记录">
      <div className="deploy-jobs">{overview.jobs.map(item => <button type="button" className="deploy-job secondary" key={item.id} onClick={() => setSelected(item.id)}>
        <span className="deploy-job-name" title={item.name}>{item.name}</span><span>{STATUS[item.status] || item.status}</span><RelTime value={item.updated_at} />
      </button>)}</div>
    </Section>}
    <Modal open={!!(target || job)} title={<>{TITLES[job?.mode || target?.mode || "install"]}{job && <small className="deploy-target">{job.username}@{job.host}</small>}</>} onClose={job ? () => setSelected("") : closeCreate} className="deploy-wizard" footer={job ? <>
      <span className="muted">{STOPPABLE.includes(job.status) ? "关闭窗口后，可从部署记录继续查看。" : STATUS[job.status]}</span>
      {STOPPABLE.includes(job.status) && <button type="button" className="secondary deploy-stop" disabled={busy || job.cancel_requested} onClick={() => void operate("stop")}>{job.cancel_requested ? "正在停止…" : "停止"}</button>}
      {job.status === "succeeded" && <Link className="link" to={`/nodes/${encodeURIComponent(job.node_id)}`} onClick={() => setSelected("")}>查看节点 →</Link>}
    </> : <>
      <button type="button" className="secondary" disabled={busy} onClick={closeCreate}>取消</button>
      {readyToConnect && <button type="submit" form="node-install-target" disabled={busy}>{busy ? "正在连接…" : "连接"}</button>}
    </>}>
      <ol className="deploy-steps">
      {STEPS.map(([key, label], index) => {
        const done = !!job && (index < currentStep || job.status === "succeeded");
        const active = index === currentStep;
        return <li key={key} className={done ? "done" : ""} aria-current={active ? "step" : undefined}>
          <div className="deploy-step-heading"><span className="deploy-step-mark" aria-label={done ? "已完成" : undefined}>{done ? "✓" : ""}</span>{label}</div>
          {active && !job && target && <div className="deploy-step-panel deploy-form">
            {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
            {!overview && !error && <p className="muted">正在检查部署条件…</p>}
            {overview && !overview.executor_online && <p className="warn">安装执行器未连接，请联系平台运维检查执行器。</p>}
            {overview?.executor_online && needsSetup && <p>平台尚未准备节点建库账号。请联系平台运维完成发布包的节点部署准备。</p>}
            {overview?.executor_online && !needsSetup && needsImage && <><p>平台缺少 {overview.version} 的签名节点镜像。</p><Link className="link" to="/upgrades?tab=images" onClick={closeCreate}>查看节点镜像 →</Link></>}
            {readyToConnect && <form id="node-install-target" onSubmit={create} className="deploy-form">
              {"name" in target && <strong>{target.name}</strong>}
              {target.mode === "reinstall" && <p className="warn">请先迁走全部用户。重装会停止旧节点，原数据库和数据卷保留。</p>}
              {field("target", "SSH 地址", {required: true, maxLength: 320, placeholder: "root@node.example.com"})}
              <label>SSH 凭据<select value={auth} onChange={e => { setAuth(e.target.value); setPasswordVisible(false); }}><option value="password">密码</option><option value="key">私钥</option></select></label>
              {auth === "password" ? <>{field("password", "登录密码", {required: true, type: passwordVisible ? "text" : "password", maxLength: 4096, autoComplete: "new-password"})}<button type="button" className="secondary sm" onClick={() => setPasswordVisible(value => !value)}>{passwordVisible ? "隐藏密码" : "显示密码"}</button></> : <>
                <label>SSH 私钥<textarea value={form.private_key} rows={5} maxLength={32768} required spellCheck={false} onChange={e => setForm({...form, private_key: e.target.value})} /></label>
                {field("passphrase", "私钥口令（如有）", {type: "password", maxLength: 4096, autoComplete: "new-password"})}
              </>}
              <details><summary>连接选项</summary>
                {field("port", "SSH 端口", {required: true, type: "number", min: 1, max: 65535})}
                {nonRoot && field("sudo_password", "sudo 密码（免密 sudo 可留空）", {type: "password", maxLength: 4096, autoComplete: "new-password"})}
              </details>
            </form>}
          </div>}
          {active && job && <div className="deploy-step-panel deploy-form">
        <strong>{job.status === "succeeded" ? "节点已就绪" : STATUS[job.status] || job.status}</strong>
        {error && <ErrorBar>{error}</ErrorBar>}
        {job.error && <ErrorBar>{job.error}</ErrorBar>}
        {job.status === "waiting_fingerprint" && <><p>核对目标机器的 SSH 主机指纹。{job.mode === "install" && "确认后自动检查并安装节点。"}</p><code className="deploy-wrap">{job.fingerprint}</code><button disabled={busy || !job.fingerprint} onClick={() => void operate("fingerprint", {fingerprint: job.fingerprint})}>{job.mode === "install" ? "确认并部署" : "确认并检查"}</button></>}
        {job.status === "waiting_confirm" && <>
          <p>{job.report?.system} / {job.report?.architecture} · 内存 {job.report?.memory_gb} GB · 磁盘剩余 {job.report?.disk_free_gb} GB</p><p>{job.report?.changes}</p>
          <p className="deploy-wrap">配置目录：/etc/kwork/nodes/{job.node_id}；节点版本：{job.version}。</p>
          <label className="deploy-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />确认在这台专用机器执行{job.mode === "adopt" ? "接管" : job.mode === "reinstall" ? "重装" : "安装"}</label>
          <button disabled={busy || !confirmed} onClick={() => void operate("install", {confirm: true})}>开始{job.mode === "adopt" ? "接管" : job.mode === "reinstall" ? "重装" : "安装"}</button>
        </>}
        {job.status === "awaiting_auth" && <>
          <p>两个引擎通过检查后，节点会自动上线。</p>
          <div className="deploy-grid">{(["claude", "codex"] as const).map(engine => <div key={engine} className="deploy-engine"><b>{engine === "claude" ? "Claude Code" : "Codex"}</b><p>{job.engines[engine] ? "已通过检查" : "尚未完成授权"}</p>{(job.subscription_engines ?? []).includes(engine) && !job.engines[engine] && <button className="secondary" disabled={busy} onClick={() => void operate("login", {engine})}>开始授权</button>}</div>)}</div>
          <button className="secondary" disabled={busy} onClick={() => void operate("check")}>重新检查配置</button>
        </>}
        {job.status === "running" && job.login && <>
          <p>{job.login.instruction}</p>{job.login.url && <a className="deploy-wrap" href={job.login.url} target="_blank" rel="noreferrer">打开账号授权页面</a>}{job.login.code && <code>{job.login.code}</code>}
          {job.engine === "claude" && <form onSubmit={e => {e.preventDefault(); void operate("input", {value: code}).then(() => setCode(""));}}><label>浏览器返回的授权码<input type="password" autoComplete="off" maxLength={4096} value={code} onChange={e => setCode(e.target.value)} /></label><button disabled={busy || !code.trim()}>提交授权码</button></form>}
        </>}
        {job.status === "succeeded" && <p>节点已就绪，可以在账号管理中分配用户。以后在「引擎与升级」维护节点版本。</p>}
        {["failed", "stopped"].includes(job.status) && <>
          <button disabled={busy} onClick={() => void operate("retry")}>核对状态后重试</button>
          <button className="secondary" disabled={busy} onClick={() => setEditingConnection(!editingConnection)}>修改登录凭据</button>
          {editingConnection && <form className="deploy-form" onSubmit={event => { event.preventDefault(); void operate("reconnect", connection); }}>
            <p className="muted">密码或私钥二选一；只更新本次任务的连接凭据，节点身份保持不变。</p>
            <label>SSH 密码<input type="password" value={connection.password} maxLength={4096} autoComplete="new-password" onChange={e => setConnection({...connection, password: e.target.value})} /></label>
            <label>SSH 私钥<textarea value={connection.private_key} maxLength={32768} rows={4} spellCheck={false} onChange={e => setConnection({...connection, private_key: e.target.value})} /></label>
            <label>私钥口令<input type="password" value={connection.passphrase} maxLength={4096} autoComplete="new-password" onChange={e => setConnection({...connection, passphrase: e.target.value})} /></label>
            <label>sudo 密码<input type="password" value={connection.sudo_password} maxLength={4096} autoComplete="new-password" onChange={e => setConnection({...connection, sudo_password: e.target.value})} /></label>
            <button disabled={busy || Boolean(connection.password) === Boolean(connection.private_key)}>更新凭据并重试</button>
          </form>}
        </>}
        {job.mode === "install" && ["failed", "stopped"].includes(job.status) && <><label className="deploy-check"><input type="checkbox" checked={cleanup} onChange={e => setCleanup(e.target.checked)} />清理本次创建的节点容器、数据卷、独立数据库和节点配置；已安装的宿主软件和系统设置保留</label><button className="secondary" disabled={busy || !cleanup} onClick={() => void operate("cleanup", {confirm: true})}>清理本次安装</button></>}
          </div>}
        </li>;
      })}
      </ol>
      {!!job?.events?.length && <details className="deploy-history"><summary>步骤记录</summary><ol>{job.events.map((event, index) => <li key={index}>{STEPS.find(([key]) => key === event.step)?.[1] || event.step} · {new Date(event.at).toLocaleTimeString("zh-CN", {hour12: false})}</li>)}</ol></details>}
    </Modal>
  </>;
}
