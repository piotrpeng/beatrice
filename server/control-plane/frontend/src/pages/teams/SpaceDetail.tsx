// 团队空间详情页：页头（添加空间所有者、⋯ 删除空间）、统计、风险提示；左边成员和数字员工两张表，右边团队信息栏（标识、所有者、角色分布、员工状态）。只有元数据，不含任务 / 评论 / 指令正文。
import { IconSpark, IconUsage, IconUsers } from "../../icons";
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  archiveTeamEmployee,
  deleteTeamEmployee,
  deleteTeamSpace,
  restoreTeamEmployee,
  setTeamMemberRole,
  transferTeamEmployee,
  type ControlPlaneOperator,
  type TeamSpaceDetail,
  type TeamSpaceEmployee,
} from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import Modal from "../../components/Modal";
import { Copyable, DetailLayout, MoreMenu, Prop, PropGroup, RelTime, Section, Stat, Stats, StatusDot, toast } from "../../components/ui";
import { engineLabel, fmt, fmtCost } from "../insights/format";
import { lifecycleLabel, lifecycleTone, message } from "../operatorShared";
import { ACCESS_LABEL, ROLE_LABEL, SEAT_NAME, SEAT_ORDER, seatOf } from "./teamShared";

type Pending = { kind: "delete"; emp: TeamSpaceEmployee } | { kind: "space" };

export default function SpaceDetail({
  token,
  detail,
  humans,
  onChanged,
  onDeleted,
}: {
  token: string;
  detail: TeamSpaceDetail;
  /** 站点内启用中的真人账号，用来添加空间所有者 */
  humans: ControlPlaneOperator[];
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const { space, members, employees } = detail;
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [ownerOpen, setOwnerOpen] = useState(false);
  const [newOwner, setNewOwner] = useState("");
  const [transfer, setTransfer] = useState<{ emp: TeamSpaceEmployee; ownerId: string } | null>(null);

  const act = async (fn: () => Promise<unknown>, ok: string, after: () => void = onChanged) => {
    setBusy(true);
    try {
      await fn();
      toast(ok);
      setPending(null);
      setTransfer(null);
      after();
    } catch (e) {
      toast(message(e), { ms: 8000 });
    } finally {
      setBusy(false);
    }
  };

  const memberIds = new Set(members.map((m) => m.user_id));
  const roleOf = new Map(members.map((m) => [m.user_id, m.role]));
  const ownerCandidates = humans.filter((h) => roleOf.get(h.id) !== "owner");
  const transferTargets = members.filter((m) => m.active && m.lifecycle === "active");
  const transferChoices = (emp: TeamSpaceEmployee) => transferTargets.filter((m) => m.user_id !== emp.owner_id);
  const risky = space.no_active_owner || space.stuck_employee_count > 0;
  const roleCount = (role: string) => members.filter((m) => m.role === role).length;
  const liveEmployees = employees.filter((e) => e.state !== "archived");
  const runningNow = employees.reduce((n, e) => n + e.active_runs, 0);
  const runs30 = employees.reduce((n, e) => n + e.runs_30d, 0);
  const aside = (
    <>
      <PropGroup title="团队信息">
        <Prop label="标识"><Copyable text={space.slug} /></Prop>
        <Prop label="所有者">{space.owners.length ? space.owners.map((o) => (o.active ? o.name : `${o.name}（已停用）`)).join("、") : <span className="tag bad">无</span>}</Prop>
        <Prop label="创建于"><RelTime value={space.created_at} /></Prop>
        {space.description && <Prop label="描述">{space.description}</Prop>}
      </PropGroup>
      <PropGroup title="成员角色">
        {Object.entries(ROLE_LABEL).map(([role, label]) => <Prop key={role} label={label}><span className="num">{roleCount(role)}</span></Prop>)}
      </PropGroup>
      <PropGroup title="数字员工">
        <Prop label="正常"><span className="num">{liveEmployees.length}</span></Prop>
        <Prop label="已归档"><span className="num">{employees.length - liveEmployees.length}</span></Prop>
        <Prop label="无人能唤醒">{space.stuck_employee_count ? <span className="tag warn">{space.stuck_employee_count}</span> : <span className="num">0</span>}</Prop>
        <Prop label="进行中的运行"><span className="num">{runningNow}</span></Prop>
        <Prop label="近 30 天运行"><span className="num">{runs30}</span></Prop>
      </PropGroup>
    </>
  );

  return (
    <>
      <div className="team-head">
        <span className="ava lg">{space.name.slice(0, 1).toUpperCase()}</span>
        <div className="team-head-id">
          <h1 className="team-title">{space.name}</h1>
          <div className="team-meta">
            <span>{space.slug}</span>
            <span>创建于 <RelTime value={space.created_at} /></span>
            <span>所有者：{space.owners.length ? space.owners.map((o) => (o.active ? o.name : `${o.name}（已停用）`)).join("、") : "无"}</span>
          </div>
        </div>
        <div className="team-head-act">
          <button type="button" className="secondary" disabled={busy} onClick={() => setOwnerOpen(true)}>添加空间所有者…</button>
          <MoreMenu label="更多操作" items={[{ key: "delete", label: "删除团队空间", danger: true, disabled: busy, onClick: () => setPending({ kind: "space" }) }]} />
        </div>
      </div>

      <Section>
        <Stats>
          <Stat icon={<IconUsers />} label="成员" value={space.member_count} />
          <Stat icon={<IconUsers />} label="数字员工" value={space.employee_count} sub={space.archived_employee_count ? `另有 ${space.archived_employee_count} 个已归档` : undefined} />
          <Stat icon={<IconSpark />} label="近 7 天运行" value={space.runs_7d} sub={space.failed_runs_7d ? <span className="tag bad">{space.failed_runs_7d} 次失败</span> : undefined} />
          <Stat icon={<IconUsage />} label="近 7 天 Token" value={fmt(space.tokens_7d)} sub={`费用 ${fmtCost(space.cost_7d)}`} />
        </Stats>
      </Section>

      {risky && (
        <div className="team-risk-box">
          {space.no_active_owner && (
            <div className="team-banner">
              <StatusDot tone="bad">没有可用的空间所有者</StatusDot>
              <span className="muted">请添加一位启用中的空间所有者。</span>
            </div>
          )}
          {space.stuck_employee_count > 0 && (
            <div className="team-banner">
              <StatusDot tone="warn">{space.stuck_employee_count} 个员工无人能唤醒</StatusDot>
              <span className="muted">请转交标为「所有者不可用」的数字员工。</span>
            </div>
          )}
        </div>
      )}

      <DetailLayout aside={aside}>
        {employees.length > 0 && (() => {
          const maxRuns = Math.max(1, ...employees.map((e) => e.runs_30d));
          const list = [...employees].sort((a, b) => SEAT_ORDER.indexOf(seatOf(a).key) - SEAT_ORDER.indexOf(seatOf(b).key) || b.runs_30d - a.runs_30d);
          const sum = SEAT_ORDER.map((k) => [k, employees.filter((e) => seatOf(e).key === k).length] as const).filter(([, n]) => n);
          return (
            <Section title="工位" desc={sum.map(([k, n]) => `${n} ${SEAT_NAME[k]}`).join(" · ")}>
              <div className="seat-board">
                {list.map((e) => {
                  const st = seatOf(e);
                  return (
                    <Link key={e.id} className={`seat-card ${st.key}`} to={`/operators/${encodeURIComponent(e.id)}`}>
                      <span className="seat-card-top">
                        <span className={`seat ${st.key}`}>{e.name.slice(0, 1)}</span>
                        <span className="seat-card-id">
                          <b>{e.name}</b>
                          <small>{e.engine ? `${engineLabel(e.engine)} · ${e.model}` : e.model || "未选模型"}</small>
                        </span>
                        <span className={`badge ${st.tone === "bad" ? "danger" : st.tone === "warn" ? "warn" : st.tone === "ok" ? "ok" : st.tone === "info" ? "info" : "neutral"}`}>{st.label}</span>
                      </span>
                      <span className="seat-card-why">{st.why}</span>
                      <span className="seat-card-runs">
                        <span>30 天干了 <b>{e.runs_30d}</b> 次</span>
                        <span className="seat-card-track"><i style={{ width: `${(e.runs_30d / maxRuns) * 100}%` }} /></span>
                      </span>
                      <span className="seat-card-foot"><span>所有者 {e.owner_name}</span><span>{e.home_node_name || "未分配节点"}</span></span>
                    </Link>
                  );
                })}
              </div>
            </Section>
          );
        })()}

        <Section title="成员" desc="角色立即生效，至少保留一位启用中的所有者。">
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>显示名</th><th>登录名</th><th>角色</th><th>账号状态</th><th>加入时间</th></tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.user_id}>
                    <td><Link className="link" to={`/operators/${encodeURIComponent(m.user_id)}`}>{m.name}</Link></td>
                    <td className="muted">{m.username}</td>
                    <td>
                      <select
                        aria-label={`${m.name} 的角色`}
                        value={m.role}
                        disabled={busy}
                        onChange={(e) => void act(() => setTeamMemberRole(token, space.id, m.user_id, e.target.value as "owner" | "admin" | "member"), "角色已更新")}
                      >
                        {Object.entries(ROLE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                    </td>
                    <td><StatusDot tone={lifecycleTone(m.lifecycle)}>{lifecycleLabel(m.lifecycle)}</StatusDot></td>
                    <td className="muted"><RelTime value={m.joined_at} /></td>
                  </tr>
                ))}
                {!members.length && <tr><td colSpan={5} className="muted">没有成员</td></tr>}
              </tbody>
            </table>
          </div>
        </Section>

        <Section title="数字员工">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名字</th><th>所有者</th><th>使用权限</th><th>节点</th><th>状态</th>
                  <th>最近运行</th><th className="num">30 天运行</th><th>操作</th>
                </tr>
              </thead>
              <tbody>
                {employees.map((e) => {
                  const archived = e.state === "archived";
                  return (
                    <tr key={e.id}>
                      <td>
                        <div className="cell-main"><Link className="link cell-trunc" title={e.name} to={`/operators/${encodeURIComponent(e.id)}`}>{e.name}</Link></div>
                        <div className="cell-sub">{e.engine ? `${engineLabel(e.engine)} · ${e.model}` : e.model || "未选模型"}</div>
                      </td>
                      <td>
                        {e.owner_name}
                        {!e.owner_ok && <> <span className="tag" title="所有者已停用或已不在此空间">所有者不可用</span></>}
                      </td>
                      <td><span className="tag">{ACCESS_LABEL[e.access] || e.access}</span></td>
                      <td className="muted">
                        {e.home_node_id ? <Link className="link" to={`/nodes/${encodeURIComponent(e.home_node_id)}`}>{e.home_node_name || e.home_node_id}</Link> : "未分配"}
                      </td>
                      <td><StatusDot tone={seatOf(e).tone}>{seatOf(e).label}</StatusDot></td>
                      <td className="muted"><RelTime value={e.last_run_at} /></td>
                      <td className="num">{e.runs_30d}</td>
                      <td>
                        <MoreMenu
                          small
                          label={`${e.name} 的操作`}
                          items={[
                            {
                              key: "transfer",
                              label: "转交…",
                              disabled: busy || !transferChoices(e).length,
                              reason: "没有其他启用中的成员可以接手",
                              onClick: () => setTransfer({ emp: e, ownerId: "" }),
                            },
                            {
                              key: "archive",
                              label: archived ? "恢复" : "归档",
                              disabled: busy,
                              onClick: () => void act(() => (archived ? restoreTeamEmployee(token, e.id) : archiveTeamEmployee(token, e.id)), archived ? "已恢复" : "已归档"),
                            },
                            { key: "delete", label: "删除", danger: true, divider: true, disabled: busy, onClick: () => setPending({ kind: "delete", emp: e }) },
                          ]}
                        />
                      </td>
                    </tr>
                  );
                })}
                {!employees.length && <tr><td colSpan={8} className="muted">这个空间没有数字员工</td></tr>}
              </tbody>
            </table>
          </div>
        </Section>
      </DetailLayout>

      <Modal
        open={ownerOpen}
        title="添加空间所有者"
        onClose={() => { setOwnerOpen(false); setNewOwner(""); }}
        footer={
          <>
            <button type="button" className="secondary" disabled={busy} onClick={() => { setOwnerOpen(false); setNewOwner(""); }}>取消</button>
            <button type="submit" form="space-owner-form" disabled={busy || !newOwner}>{busy ? "处理中…" : "设为空间所有者"}</button>
          </>
        }
      >
        <form
          id="space-owner-form"
          className="team-modal-form"
          onSubmit={(ev) => {
            ev.preventDefault();
            if (newOwner) void act(() => setTeamMemberRole(token, space.id, newOwner, "owner"), "已添加空间所有者", () => { setOwnerOpen(false); setNewOwner(""); onChanged(); });
          }}
        >
          <label>
            启用中的真人账号
            <select aria-label="选择空间所有者" value={newOwner} disabled={busy} onChange={(ev) => setNewOwner(ev.target.value)}>
              <option value="">选一个启用中的真人账号…</option>
              {ownerCandidates.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.display_name || h.username}（{h.username}）{memberIds.has(h.id) ? `· 现为${ROLE_LABEL[roleOf.get(h.id) || "member"]}` : "· 非成员，将加入"}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">所选账号将获得空间所有者权限，现有所有者仍保有权限。未加入的账号会同时加入这个团队空间。</p>
          {!ownerCandidates.length && <p className="muted">没有可指定的启用中真人账号。</p>}
        </form>
      </Modal>
      <Modal
        open={transfer !== null}
        title="转交数字员工"
        onClose={() => setTransfer(null)}
        footer={
          <>
            <button type="button" className="secondary" disabled={busy} onClick={() => setTransfer(null)}>取消</button>
            <button type="submit" form="employee-transfer-form" disabled={busy || !transfer?.ownerId}>{busy ? "处理中…" : "确认转交"}</button>
          </>
        }
      >
        {transfer && (
          <form
            id="employee-transfer-form"
            className="team-modal-form"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (transfer.ownerId) void act(() => transferTeamEmployee(token, transfer.emp.id, transfer.ownerId), "已转交");
            }}
          >
            <label>
              转交 {transfer.emp.name} 给
              <select aria-label={`转交 ${transfer.emp.name}`} value={transfer.ownerId} disabled={busy} onChange={(ev) => setTransfer({ ...transfer, ownerId: ev.target.value })}>
                <option value="">选一位成员…</option>
                {transferChoices(transfer.emp).map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
              </select>
            </label>
            <p className="muted">
              新所有者可以管理这名数字员工。团队成员按「使用权限」使用。
              {transfer.emp.state === "archived" && "这名数字员工已归档，恢复后才能使用。"}
            </p>
          </form>
        )}
      </Modal>
      <ConfirmDialog
        open={pending?.kind === "delete"}
        title="删除数字员工"
        body={
          pending?.kind === "delete" ? (
            <>
              <p>将删除 {pending.emp.name}：清掉节点上的工位和 Linux 用户，不可恢复。</p>
              <p className="muted">它负责的未完成任务会清空负责人，它负责的自动化会暂停；历史记录里保留它的名字。</p>
            </>
          ) : undefined
        }
        confirmLabel="确认删除"
        danger
        busy={busy}
        onConfirm={() => pending?.kind === "delete" && void act(() => deleteTeamEmployee(token, pending.emp.id), "员工已删除")}
        onCancel={() => setPending(null)}
      />
      <ConfirmDialog
        open={pending?.kind === "space"}
        title="删除团队空间"
        body="空间内的任务、项目和对话将永久删除。数字员工的 Linux 用户和工位会在后台清理。清理失败的员工可在「已删空间遗留的数字员工」处理。"
        confirmLabel="确认删除"
        danger
        busy={busy}
        requiredInput={space.name}
        inputLabel={`输入空间名 ${space.name} 以确认`}
        onConfirm={() => void act(() => deleteTeamSpace(token, space.id), "团队空间已删除", onDeleted)}
        onCancel={() => setPending(null)}
      />
    </>
  );
}
