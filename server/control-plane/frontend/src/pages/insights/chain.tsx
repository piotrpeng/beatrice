// 概览的「服务链路」：客户端 → 控制面 → 执行节点 → 引擎 → 模型网关。
// 每一段写状态和原因，问题挂在出事的那一段上；连线颜色跟下游那一段走。
import { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Tone } from "../../components/ui";

export type ChainStage = {
  key: string;
  name: string;
  icon: ReactNode;
  tone: Tone;
  /** 一句话状态：「2/2 在线」「v1.4.2」「就绪」 */
  state: ReactNode;
  /** 原因 / 补充事实，最多两三行 */
  facts: ReactNode[];
  to?: string;
};

const WORD: Record<Tone, string> = { ok: "正常", warn: "留意", bad: "故障", info: "信息", off: "读不到" };

export function ServiceChain({ stages }: { stages: ChainStage[] }) {
  return (
    <ol className="chain" aria-label="服务链路">
      {stages.map((s, i) => {
        const body = (
          <>
            <span className="chain-top">
              <span className={`chain-ic ${s.tone}`}>{s.icon}</span>
              <span className={`chain-st ${s.tone}`}>
                <i />
                {WORD[s.tone]}
              </span>
            </span>
            <span className="chain-name">{s.name}</span>
            <b className="chain-state">{s.state}</b>
            <span className="chain-facts">
              {s.facts.map((f, j) => (
                <span key={j}>{f}</span>
              ))}
            </span>
          </>
        );
        return (
          <li key={s.key} className={`chain-step ${s.tone}`}>
            {i > 0 && <span className={`chain-link ${s.tone}`} aria-hidden />}
            {s.to ? (
              <Link className="chain-card" to={s.to}>
                {body}
              </Link>
            ) : (
              <div className="chain-card">{body}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

const ico = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {d}
  </svg>
);
export const IcoLaptop = () => ico(<><rect x="4" y="5" width="16" height="11" rx="2" /><path d="M2 19h20" /></>);
export const IcoCP = () => ico(<><rect x="3" y="4" width="18" height="6" rx="2" /><rect x="3" y="14" width="18" height="6" rx="2" /><path d="M7 7h.01M7 17h.01" /></>);
export const IcoNodes = () => ico(<><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>);
export const IcoEngine = () => ico(<><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" /><circle cx="12" cy="12" r="3.5" /></>);
export const IcoGateway = () => ico(<><path d="M4 12h6M14 12h6" /><path d="M10 8l4 4-4 4" /><circle cx="12" cy="12" r="9" /></>);
