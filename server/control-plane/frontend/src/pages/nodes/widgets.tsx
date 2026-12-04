import { ReactNode } from "react";

/** 一行提示：12 / t3，没有色块和分隔线；warn 稍深，bad 用危险色。 */
export function Note({ value, tone = "warn", pad }: { value: ReactNode; tone?: "warn" | "bad" | "bare"; pad?: boolean }) {
  return value ? <p className={`nw-note ${tone}${pad ? " pad" : ""}`}>{value}</p> : null;
}
