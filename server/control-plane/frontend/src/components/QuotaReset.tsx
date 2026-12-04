// 「重置本档 5 小时用量」：账号详情、账号列表「需要关注」、额度页共用同一个确认弹窗和记录表。
// 重置只清本档已用量，窗口和重置时间不动、用量统计不受影响；每次重置控制面都留一条记录。
import { useState } from "react";
import { resetTokenQuotas, type TokenQuotaReset } from "../api";
import ConfirmDialog from "./ConfirmDialog";
import { AccountLabel, useAccountIndex } from "./AccountLabel";
import { EmptyState, RelTime, toast } from "./ui";
import { errorMessage, notifyErr, tokens } from "../pages/models/common";

export type QuotaResetTarget = { user_id: string; label: string };

/** ask(targets) 弹确认，确认后逐个重置；完成（含部分失败）后调 onDone 刷新。dialog 需渲染到页面里。 */
export function useQuotaReset(token: string | null | undefined, onDone: () => unknown) {
  const [targets, setTargets] = useState<QuotaResetTarget[] | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (list: QuotaResetTarget[]) => {
    if (!token) return;
    setBusy(true);
    try {
      const { results } = await resetTokenQuotas(token, list.map((t) => t.user_id));
      const failed = results.filter((r) => !r.ok);
      const okCount = results.length - failed.length;
      if (okCount) toast(list.length === 1 ? `${list[0].label} 本档用量已重置` : `已重置 ${okCount} 个账号的本档用量`);
      if (failed.length) notifyErr(`${failed.length} 个账号没重置成：${failed.map((r) => `${r.username || r.user_id}（${r.error}）`).join("；")}`);
      setTargets(null);
    } catch (e) {
      notifyErr(`重置失败：${errorMessage(e)}`);
    } finally {
      setBusy(false);
      await onDone();
    }
  };

  const dialog = (
    <ConfirmDialog
      open={targets !== null}
      title={targets?.length === 1 ? `重置 ${targets[0].label} 的本档用量？` : `重置 ${targets?.length ?? 0} 个账号的本档用量？`}
      body={<p className="muted">本档已用量清零，马上能继续发消息；窗口和重置时间不变，用量统计照常保留。会留一条重置记录。</p>}
      confirmLabel="重置用量"
      busy={busy}
      onConfirm={() => targets && void run(targets)}
      onCancel={() => setTargets(null)}
    />
  );
  return { ask: setTargets, busy, dialog };
}

const timeText = (epoch: number) => new Date(epoch * 1000).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

/** 重置记录列表（抽屉和账号用量页共用）；showAccount=false 时用在单个账号里，不列账号名。 */
export function QuotaResetList({ resets, showAccount = true, error = false }: { resets: TokenQuotaReset[] | null; showAccount?: boolean; error?: boolean }) {
  const accounts = useAccountIndex();
  if (!resets?.length) return <EmptyState loading={resets === null && !error}>还没有重置过</EmptyState>;
  return (
    <ul className="qr-list">
      {resets.map((r) => (
        <li key={r.id}>
          <div className="qr-top">
            <span>
              {showAccount && <><AccountLabel op={accounts.get(r.user_id)} fallback={r.username} /> · </>}
              {r.window_start ? `清掉 ${tokens(r.used_before)}` : <span className="muted">当时没有窗口，未改动</span>}
              <span className="muted"> / 上限 {r.limit ? tokens(r.limit) : "不限"}</span>
            </span>
            <RelTime value={r.created_at} />
          </div>
          <div className="qr-sub">
            {r.resets_at ? `那一档 ${timeText(r.resets_at)} 重置` : "那一档没有重置时间"}
            {r.client_ip ? ` · 管理端 ${r.client_ip}` : ""}
          </div>
        </li>
      ))}
    </ul>
  );
}
