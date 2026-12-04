// 账号详情里和团队空间有关的几块：数字员工信息卡、真人停用 / 删除时的团队影响。
import { Link } from "react-router-dom";
import type { OperatorTeam } from "../../api";
import { engineName } from "../../components/SessionTable";
import { Field, Fields, RelTime, Section, StatusDot } from "../../components/ui";
import type { OperatorRow } from "../operatorShared";

export const ACCESS_LABEL = { private: "仅自己", members: "指定成员", space: "整个团队空间" } as const;

export const spaceLink = (id: string, name: string) => <Link className="acc-link" to={`/teams/${encodeURIComponent(id)}`}>{name}</Link>;

export function EmployeeCard({ operator }: { operator: OperatorRow }) {
  const e = operator.employee;
  if (!e) {
    return (
      <Section title="数字员工">
        <p className="resource-warning">所在团队空间已删除，只剩节点上的 Linux 用户和工位，删除即清理。</p>
      </Section>
    );
  }
  return (
    <Section title="数字员工">
      <Fields min={200}>
        <Field label="所属空间">{spaceLink(e.space_id, e.space_name)}</Field>
        <Field label="所有者">
          {e.owner_name || "-"}
          {!e.owner_ok && <> <span className="tag acc-warn">所有者不可用</span></>}
        </Field>
        <Field label="引擎 / 模型">{engineName(e.engine)} · {e.model || "-"}</Field>
        <Field label="使用权限">{ACCESS_LABEL[e.access] ?? e.access}</Field>
        <Field label="员工状态">
          <StatusDot tone={e.state === "archived" ? "warn" : "ok"}>{e.state === "archived" ? "已归档" : "正常"}</StatusDot>
        </Field>
        <Field label="最近运行"><RelTime value={e.last_run_at} empty="从未运行" /></Field>
        <Field label="进行中运行">{e.active_runs}</Field>
      </Fields>
      {!e.owner_ok && <p className="muted acc-empty">所有者已停用或已不在这个空间，请在「团队空间」转交这名数字员工。</p>}
    </Section>
  );
}

/** 真人停用 / 归档确认框里列出对团队侧的影响；没有影响返回 null。 */
export function HumanImpact({ team }: { team?: OperatorTeam }) {
  if (!team) return null;
  const owned = team.spaces.filter((s) => s.role === "owner");
  const sole = owned.filter((s) => s.sole_owner);
  if (!owned.length && !team.employees.length) return null;
  return (
    <ul>
      {owned.length > 0 && <li>他是 {owned.map((s) => s.name).join("、")} 的所有者。</li>}
      {sole.length > 0 && <li>{sole.map((s) => s.name).join("、")} 停用后将没有可用的空间所有者。</li>}
      {team.employees.length > 0 && <li>名下 {team.employees.length} 个数字员工（{team.employees.map((x) => x.name).join("、")}），停用后谁也唤醒不了，直到转交。</li>}
      <li>团队里的成员关系不会自动变更，到「团队空间」页处理。</li>
    </ul>
  );
}

/** 真人删除的阻断原因；可以删返回 null。 */
export function humanDeleteBlock(team?: OperatorTeam) {
  if (!team) return null;
  const sole = team.spaces.filter((s) => s.sole_owner);
  if (!sole.length && !team.employees.length) return null;
  return (
    <>
      {sole.length > 0 && <>他是 {sole.map((s, i) => <span key={s.id}>{i > 0 && "、"}{spaceLink(s.id, s.name)}</span>)} 唯一的空间所有者，请先添加另一位所有者。</>}
      {sole.length > 0 && team.employees.length > 0 && " "}
      {team.employees.length > 0 && <>名下还有数字员工 {team.employees.map((x, i) => <span key={x.id}>{i > 0 && "、"}{x.name}（{spaceLink(x.space_id, x.space_name)}）</span>)}，先转交。</>}
    </>
  );
}
