// 详情页头下面的迁移横条：进行中 / 失败 / 已取消 / 成功待清理源节点，任何页签都看得到。明细（文件数、起止时间、用时、失败原因）点「详情」展开。
import { useState } from "react";
import { cancelOperatorMigration, cleanupMigratedSource, discardMigrationStaging } from "../../api";
import { Field, Fields, ProgressBanner, usePersistedState } from "../../components/ui";
import { fmtTime, migrationElapsed } from "./data";
import { MIGRATION_CANCELLABLE, MIGRATION_PHASES, MigrationProgress, nodeLabelOf } from "./migrationParts";
import type { DetailCtx } from "./types";

export default function MigrationBanner({ ctx }: { ctx: DetailCtx }) {
  const { migration, nodes, token } = ctx;
  const [open, setOpen] = useState<boolean | null>(null);
  // 关掉的横条记在本机；已结束的迁移只在结束后 3 天内提示，之后要看去日志
  const [hidden, setHidden] = usePersistedState<string[]>("migration-banner-hidden", []);
  if (!migration) return null;
  const done = migration.state !== "running";
  const key = `${migration.id}:${migration.state}`;
  const hide = () => setHidden([...hidden.filter((k) => k !== key), key].slice(-50));
  if (hidden.includes(key)) return null;
  const finishedAt = migration.finished_at ? new Date(migration.finished_at).getTime() : NaN;
  if (done && Number.isFinite(finishedAt) && Date.now() - finishedAt > 3 * 86400_000) return null;
  // 迁完后又改回了别的节点：源节点数据清理不再适用，不提示
  if (migration.state === "succeeded" && ctx.operator.home_node_id !== migration.target_node_id) return null;

  const route = `${nodeLabelOf(nodes, migration.source_node_id)} → ${nodeLabelOf(nodes, migration.target_node_id)}`;
  const phase = MIGRATION_PHASES[migration.phase] || migration.phase;
  const total = Number(migration.bytes_total || 0);
  const percent = !done && total > 0 ? Math.floor((Math.min(Number(migration.bytes_done || 0), total) / total) * 100) : null;
  const failed = migration.state === "failed";
  const resumable = failed && !migration.flipped;
  const shown = open ?? failed;
  const disabled = ctx.busy;

  const text =
    migration.state === "running" ? `正在迁移 ${route} · ${phase}${percent !== null ? ` · ${percent}%` : ""}${migration.cancel_requested ? " · 正在取消…" : ""}`
    : migration.state === "succeeded" ? `已迁移完成 ${route}，源节点数据待清理`
    : failed ? `迁移失败 ${route} · 停在「${phase}」`
    : `迁移已取消 ${route}`;

  return (
    <div className="acc-mig">
      <ProgressBanner
        percent={percent}
        actions={
          <>
            {migration.state === "running" && MIGRATION_CANCELLABLE.has(migration.phase) && !migration.cancel_requested && (
              <button type="button" className="secondary sm" disabled={disabled} onClick={() => void ctx.run(async () => { ctx.setMigration((await cancelOperatorMigration(token, migration.id)).migration); }, "已请求取消，目标节点上已传的部分会删掉", { reload: "control" })}>取消迁移</button>
            )}
            {resumable && (
              <button type="button" className="secondary sm" disabled={disabled} onClick={() => void ctx.run(async () => { await discardMigrationStaging(token, migration.id); }, "已清理目标节点上的暂存", { reload: "control" })}>放弃续传</button>
            )}
            {migration.state === "succeeded" && (
              <button type="button" className="danger sm" disabled={disabled} onClick={() => void ctx.run(async () => { await cleanupMigratedSource(token, { migrationId: migration.id }); hide(); }, "源节点数据已清理", { reload: "control" })}>清理源节点数据</button>
            )}
            <button type="button" className="quiet sm" onClick={() => setOpen(!shown)}>{shown ? "收起" : failed ? "失败原因" : "详情"}</button>
            {done && <button type="button" className="quiet sm" onClick={hide}>关闭</button>}
          </>
        }
      >
        {text}
      </ProgressBanner>
      {shown && (
        <div className="acc-mig-detail">
          <MigrationProgress migration={migration} />
          <Fields min={140}>
            <Field label="文件数">{migration.files_total != null ? migration.files_total.toLocaleString("zh-CN") : "-"}</Field>
            <Field label="开始">{fmtTime(migration.created_at)}</Field>
            <Field label="结束">{migration.finished_at ? fmtTime(migration.finished_at) : migration.state === "running" ? "进行中" : "-"}</Field>
            <Field label="用时">{migrationElapsed(migration.created_at, migration.finished_at)}</Field>
          </Fields>
          {migration.error && <p className="err acc-empty">失败原因：{migration.error}</p>}
          {resumable && <p className="muted acc-empty">已传到目标节点的部分保留着，再次「迁移到其它节点…」选同一个目标会接着传；不打算再迁就放弃续传，释放目标节点磁盘。</p>}
        </div>
      )}
    </div>
  );
}
