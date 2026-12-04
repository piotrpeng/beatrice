// 详情页右侧属性栏：归属节点、模型分组、两种额度可就地改；下面是本档用量（可就地重置、带上次重置时间）和近 7 天趋势、账号身份信息。状态的修改在头部「⋯」菜单。
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getOperatorNodeUsage, listTokenQuotaResets, setOperatorModelGroup, setOperatorNodeTokenQuota, setOperatorNodeWorkspaceQuota, type AdminData, type ModelGroup } from "../../api";
import { nodeStatus } from "../../components/NodeSelect";
import { accountName } from "../../components/AccountLabel";
import { useQuotaReset } from "../../components/QuotaReset";
import { AsideStat, Copyable, InlineSelect, Meter, Prop, PropGroup, RelTime, StatusDot } from "../../components/ui";
import { isAi } from "../operatorShared";
import { bytes, dotTone, pick, quotaInfo, quotaRaw, rowsOf, tokens } from "./data";
import type { DetailCtx, NodeMoveMode, QuotaKind } from "./types";

const groupCount = (group: ModelGroup, engine: "claude" | "codex") => (group.model_ids?.[engine] || []).length;
export const groupEmpty = (group: ModelGroup) => !groupCount(group, "claude") && !groupCount(group, "codex");
export { groupCount };

export const saveQuota = (ctx: DetailCtx, kind: QuotaKind, raw: number | null) =>
  kind === "token"
    ? setOperatorNodeTokenQuota(ctx.token, ctx.operator.id, raw)
    : setOperatorNodeWorkspaceQuota(ctx.token, ctx.operator.id, raw);

/** 额度的就地编辑：跟随默认 / 不限直接保存，自定义弹框填数。 */
export function QuotaCell({ ctx, kind }: { ctx: DetailCtx; kind: QuotaKind }) {
  const q = quotaInfo(ctx.detail);
  const token = kind === "token";
  const mode = token ? q.tokenMode : q.wsMode;
  const limit = token ? q.tokenLimit : q.wsLimit;
  const custom = token ? q.tokenCustomM : q.wsCustomMb;
  const fmt = (n: number) => (token ? tokens(n) : bytes(n));
  const display =
    ctx.nodeError ? "不可用"
    : mode === "unlimited" ? "不限"
    : mode === "custom" ? `自定义 ${fmt(token ? (custom || 0) * 1e6 : (custom || 0) * 1048576)}`
    : `跟随默认${limit ? ` · ${fmt(limit)}` : ""}`;
  const toRaw = (m: string): number | null => (m === "unlimited" ? 0 : null);
  const prevRaw = quotaRaw(kind, q);
  const save = (raw: number | null) => saveQuota(ctx, kind, raw);
  const name = token ? "Token 额度" : "磁盘配额";

  return (
    <InlineSelect
      value={mode}
      display={display}
      disabled={!!ctx.nodeError}
      options={[
        { value: "global", label: "跟随默认" },
        { value: "unlimited", label: "不限" },
        mode === "custom" ? { value: "edit", label: "修改自定义值…" } : { value: "custom", label: "自定义…" },
      ]}
      onChange={(next) => {
        if (next === "custom" || next === "edit") {
          ctx.editQuota(kind);
          return;
        }
        return ctx.run(() => save(toRaw(next)), `${name}已保存`, {
          rethrow: true,
          undo: () => void ctx.run(() => save(prevRaw), `${name}已恢复`),
        });
      }}
    />
  );
}

/** 本档 Token、磁盘占用、近 7 天柱图；数字来自归属节点。 */
function UsageGroup({ ctx }: { ctx: DetailCtx }) {
  const { token, operator, detail, nodeError } = ctx;
  const q = quotaInfo(detail);
  const [daily, setDaily] = useState<AdminData[]>([]);
  const [lastReset, setLastReset] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getOperatorNodeUsage(token, operator.id, 7)
      .then((r) => live && setDaily(rowsOf(r, "daily")))
      .catch(() => live && setDaily([]));
    listTokenQuotaResets(token, operator.id)
      .then((r) => live && setLastReset(r.resets[0]?.created_at ?? null))
      .catch(() => live && setLastReset(null));
    return () => {
      live = false;
    };
  }, [token, operator.id, ctx.rev]);
  const reset = useQuotaReset(token, ctx.reloadAll);
  const maxDay = Math.max(1, ...daily.map((d) => Number(d.total_tokens || 0)));
  const weekTokens = daily.reduce((sum, d) => sum + Number(d.total_tokens || 0), 0);
  const resets = q.resetsAt
    ? `${new Date(Number(q.resetsAt) * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 重置`
    : "按管理员统一配置的固定窗口统计";

  return (
    <PropGroup title="用量" action={<button type="button" className="quiet sm" onClick={() => ctx.goTab("usage")}>详细用量 →</button>}>
      <AsideStat
        label="5 小时 Token"
        value={nodeError ? "—" : tokens(q.tokenUsed)}
        unit={nodeError ? undefined : q.tokenPct === null ? "/ 不限" : `/ ${tokens(q.tokenLimit)}`}
        meter={!nodeError && q.tokenPct !== null ? <Meter value={q.tokenPct} warnAt={79} badAt={99} label="" /> : undefined}
        sub={
          nodeError ? "不可用" : (
            <span className="aside-stat-act">
              <span>{resets}{lastReset && <> · 上次重置 <RelTime value={lastReset} /></>}</span>
              {q.tokenUsed > 0 && (
                <button type="button" className="quiet sm" disabled={reset.busy} onClick={() => reset.ask([{ user_id: operator.id, label: accountName(operator) }])}>重置用量</button>
              )}
            </span>
          )
        }
      />
      {reset.dialog}
      <AsideStat
        label="磁盘占用"
        value={nodeError ? "—" : bytes(q.wsUsed)}
        unit={nodeError ? undefined : q.wsPct === null ? "/ 不限" : `/ ${bytes(q.wsLimit)}`}
        meter={!nodeError && q.wsPct !== null ? <Meter value={q.wsPct} warnAt={79} badAt={99} label="" /> : undefined}
        sub={nodeError ? "不可用" : undefined}
      />
      <div className="aside-stat">
        <span className="aside-stat-top"><span>近 7 天</span><b>{daily.length ? tokens(weekTokens) : "—"}{daily.length > 0 && <small>Token</small>}</b></span>
        {daily.length && weekTokens > 0 ? (
          <div className="acc-mini">
            {daily.map((d, i) => {
              const n = Number(d.total_tokens || 0);
              const day = String(d.day || d.date || i);
              return (
                <div className="acc-mini-col" key={day} title={`${day}: ${tokens(n)} Token`}>
                  <i style={{ height: `${Math.max(Math.round((n / maxDay) * 100), n ? 4 : 0)}%` }} />
                  <span>{day.slice(-2)}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <span className="aside-stat-sub">{daily.length ? "近 7 天没有用量" : "节点没有返回近 7 天用量"}</span>
        )}
      </div>
    </PropGroup>
  );
}

export default function Attrs({ ctx }: { ctx: DetailCtx }) {
  const { operator, nodes, groups, token } = ctx;
  const ai = isAi(operator);
  const home = nodes.find((node) => node.id === operator.home_node_id);
  const homeState = home ? nodeStatus(home) : null;
  const groupId = operator.model_group_id || "";
  const group = groups.find((item) => item.id === groupId);
  const lastLogin = operator.last_login_at ?? pick(operator as Record<string, any>, "login.last_login_at");
  const aiBusy = (operator.employee?.active_runs ?? 0) > 0;
  const migrating = ctx.migration?.state === "running";

  return (
    <>
      <PropGroup>
        <Prop label="归属节点" hint={home && <Link className="acc-link" to={`/nodes/${encodeURIComponent(home.id)}`}>节点详情</Link>}>
          <InlineSelect
            value=""
            display={
              operator.home_node_id
                ? <StatusDot tone={dotTone(homeState?.tone || "neutral")}><span className="cell-trunc" title={operator.home_node_name || home?.name || operator.home_node_id}>{operator.home_node_name || home?.name || operator.home_node_id}</span></StatusDot>
                : <StatusDot tone="bad">未分配</StatusDot>
            }
            options={
              operator.home_node_id
                ? [
                    { value: "migrate", label: "迁移到其它节点…", hint: aiBusy ? "员工还有运行未结束" : migrating ? "已有迁移在进行" : "搬数据，先预检", disabled: aiBusy || migrating },
                    { value: "assign", label: "仅改归属（不搬数据）…", hint: aiBusy ? "员工还有运行未结束" : "用户在目标节点得到空环境", disabled: aiBusy },
                  ]
                : [{ value: "assign", label: "分配到节点…", hint: aiBusy ? "员工还有运行未结束" : "分配后用户即可在该节点上使用", disabled: aiBusy }]
            }
            onChange={(next) => ctx.moveNode(next as NodeMoveMode)}
          />
        </Prop>

        <Prop
          label="模型分组"
          hint={
            group
              ? groupEmpty(group)
                ? <span className="err">该分组两个引擎都是空清单，此账号没有模型可用</span>
                : (["claude", "codex"] as const).filter((engine) => groupCount(group, engine)).map((engine) => `${engine} ${groupCount(group, engine)} 个`).join(" · ")
              : "按平台默认分组"
          }
        >
          <InlineSelect
            value={groupId}
            display={<span className="cell-trunc" title={operator.model_group_name || group?.name || "未挂组"}>{operator.model_group_name || group?.name || "未挂组"}</span>}
            options={[
              { value: "", label: "不挂分组", hint: "按平台默认" },
              ...groups.map((item) => ({
                value: item.id,
                label: item.name,
                hint: groupEmpty(item) ? "空清单" : `claude ${groupCount(item, "claude")} / codex ${groupCount(item, "codex")}`,
              })),
            ]}
            onChange={(next) =>
              ctx.run(() => setOperatorModelGroup(token, operator.id, next || null), next ? "模型分组已更新" : "已摘掉模型分组，该账号按平台默认分组算", {
                reload: "control",
                rethrow: true,
                undo: () => void ctx.run(() => setOperatorModelGroup(token, operator.id, groupId || null), "模型分组已恢复", { reload: "control" }),
              })
            }
          />
        </Prop>

        {ai ? (
          <Prop label="5 小时额度"><span className="muted">没有自己的额度，用量记在叫它干活的人头上</span></Prop>
        ) : (
          <Prop label="5 小时额度"><QuotaCell ctx={ctx} kind="token" /></Prop>
        )}
        <Prop label="磁盘配额"><QuotaCell ctx={ctx} kind="workspace" /></Prop>
      </PropGroup>

      <UsageGroup ctx={ctx} />

      <PropGroup title="身份">
        <Prop label="类型">{ai ? "数字员工" : "真人"}</Prop>
        <Prop label="登录名"><Copyable text={operator.username} /></Prop>
        {!ai && (
          <Prop label="域账号" hint={<Link className="acc-link" to="/domain-accounts">域账号对照</Link>}>
            {operator.ldap_username ? <Copyable text={operator.ldap_username} /> : <span className="muted">未绑定，用本地密码登录</span>}
          </Prop>
        )}
        <Prop label="Unix 用户">{operator.unix_user ? <Copyable text={operator.unix_user} /> : <span className="muted">未 provision</span>}</Prop>
        {operator.unix_user && <Prop label="UID"><Copyable text={String(operator.unix_uid ?? "")}>{operator.unix_uid ?? "?"}</Copyable></Prop>}
        <Prop label="ID"><Copyable text={operator.id}>{operator.id.length > 12 ? `${operator.id.slice(0, 8)}…` : operator.id}</Copyable></Prop>
        <Prop label="创建于"><RelTime value={operator.created_at} /></Prop>
        {!ai && <Prop label="最近登录"><RelTime value={lastLogin} empty="从未登录" /></Prop>}
      </PropGroup>
    </>
  );
}
