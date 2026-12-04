import { useEffect, useState } from "react";
import type { ControlSettings } from "../../api";
import { Section } from "../../components/ui";
import { notifyErr, saveSettings } from "../models/common";

export function QuotaSchedule({ token, quota, onSaved }: {
  token: string | null;
  quota: NonNullable<ControlSettings["token_quota"]>;
  onSaved: (settings: ControlSettings) => Promise<void>;
}) {
  const [start, setStart] = useState(quota.day_start);
  const [timezone, setTimezone] = useState(quota.timezone);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setStart(quota.day_start); setTimezone(quota.timezone); }, [quota.day_start, quota.timezone]);
  const minutes = /^([01]\d|2[0-3]):[0-5]\d$/.test(start) ? Number(start.slice(0, 2)) * 60 + Number(start.slice(3)) : null;
  const hm = (offset: number) => {
    const m = ((minutes ?? 0) + offset) % 1440;
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const preview = minutes === null ? "请选择每日起始时间" : [0, 300, 600, 900, 1200].map((m, i) => `${hm(m)}–${hm(i === 4 ? 1440 : m + 300)}`).join("、");
  return <Section title="统一额度窗口" desc="所有用户共用时间表，各自的额度上限独立；每天最后一档 4 小时，仍按完整单档额度计算。">
    <form onSubmit={async (event) => {
      event.preventDefault();
      if (!token || saving) return;
      setSaving(true);
      try {
        const next = await saveSettings(token, { token_quota_day_start: start, token_quota_timezone: timezone }, "统一额度窗口已保存");
        if (next) await onSaved(next);
      } catch (error) { notifyErr(error instanceof Error ? error.message : String(error)); }
      finally { setSaving(false); }
    }}>
      <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "end" }}>
          <label>每日起始时间 <span className="input"><input aria-label="每日起始时间" type="time" required step={60} value={start} onChange={(event) => setStart(event.target.value)} /></span></label>
          <label style={{ minWidth: 0 }}>时区 <span className="input"><input aria-label="额度时区" required maxLength={64} placeholder="Asia/Shanghai" value={timezone} onChange={(event) => setTimezone(event.target.value)} /></span></label>
          <button type="submit" disabled={!token || minutes === null || !timezone.trim() || (start === quota.day_start && timezone === quota.timezone)}>{saving ? "保存中…" : "保存窗口"}</button>
        </div>
        <p style={{ overflowWrap: "anywhere" }}>{preview}</p>
        <p className="muted">保存后按新时间表重新统计本档实际用量，历史记录保留。上游订阅的重置时间由上游决定。</p>
      </fieldset>
    </form>
  </Section>;
}
