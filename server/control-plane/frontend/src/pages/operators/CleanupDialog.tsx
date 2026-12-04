// 清理节点数据：勾选范围，再输入账号名确认。不可恢复。
import { FormEvent, useState } from "react";
import { cleanupOperatorNodeData } from "../../api";
import Modal from "../../components/Modal";
import { nodeLabelOf } from "./migrationParts";
import type { DetailCtx } from "./types";

const SCOPES: Array<[string, string]> = [
  ["sessions", "会话与 turn 记录"],
  ["workspaces", "工作区文件"],
  ["runtime", "运行时进程与状态"],
  ["isolation", "Linux 用户与隔离绑定"],
];

export default function CleanupDialog({ ctx, onClose }: { ctx: DetailCtx; onClose: () => void }) {
  const { operator, token } = ctx;
  const [scopes, setScopes] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  const nodeName = operator.home_node_id ? operator.home_node_name || nodeLabelOf(ctx.nodes, operator.home_node_id) : "未分配节点";
  const toggle = (scope: string) => setScopes((cur) => (cur.includes(scope) ? cur.filter((item) => item !== scope) : [...cur, scope]));
  const ready = scopes.length > 0 && typed === operator.username && !ctx.busy;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    onClose();
    void ctx.run(async () => { await cleanupOperatorNodeData(token, operator.id, scopes); }, "节点数据已清理");
  };

  return (
    <Modal
      open
      title="永久清理节点数据"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose}>取消</button>
          <button type="submit" form="cleanup-form" className="danger" disabled={!ready}>确认清理</button>
        </>
      }
    >
      <form id="cleanup-form" onSubmit={submit}>
        <p>清理 {nodeName} 上勾选的范围，不可恢复，需输入账号名确认。</p>
        <div className="cleanup-options">
          {SCOPES.map(([scope, label]) => (
            <label key={scope}><input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggle(scope)} /><span>{label}</span></label>
          ))}
        </div>
        <label>
          输入账号 {operator.username} 以确认
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
      </form>
    </Modal>
  );
}
