// 管理端公用小组件：页面骨架、卡片、状态点、仪表条、分段控件、开关、设置行、右侧属性栏、toast、
// 就地编辑、复制、相对时间、记住筛选；列表页工具栏、详情页返回链接与容器。
import { Children, ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { IconBack, IconClose } from "../icons";
import { copyText } from "../copyText";

export function PageHeader({
  title,
  count,
  desc,
  crumb,
  actions,
  busy,
}: {
  title: ReactNode;
  count?: ReactNode;
  desc?: ReactNode;
  crumb?: ReactNode;
  /** 右侧操作区：次要操作 → 刷新 → 主操作（反相按钮放最右）。 */
  actions?: ReactNode;
  /** 刷新中：保留旧数据，只在页头右侧显示灰字「刷新中…」。 */
  busy?: boolean;
}) {
  return (
    <header className="page-head">
      <div className="page-head-main">
        <div>
          {crumb && <p className="page-crumb">{crumb}</p>}
          <h1 className="page-title">
            {title}
            {count != null && <span className="page-count"> {count}</span>}
          </h1>
          {desc && <p className="page-desc">{desc}</p>}
        </div>
      </div>
      {(actions || busy) && (
        <div className="page-actions">
          {busy && <span className="page-busy">刷新中…</span>}
          {actions}
        </div>
      )}
    </header>
  );
}

export function PageBody({ children }: { children: ReactNode }) {
  return <div className="page-body">{children}</div>;
}

export function Card({ children, pad = true, className = "" }: { children: ReactNode; pad?: boolean; className?: string }) {
  return <div className={`card${pad ? " pad" : ""}${className ? " " + className : ""}`}>{children}</div>;
}

/** 加载中 / 空：卡片内居中灰字。loading 为真时固定显示「加载中…」，否则显示 children。 */
export function EmptyState({ children, loading }: { children?: ReactNode; loading?: boolean }) {
  return <div className="empty-state">{loading ? "加载中…" : children}</div>;
}

/** 出错：页头下方一条浅底细边的错误条，危险色文字，可带「重试」。 */
export function ErrorBar({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <div className="error-bar" role="alert">
      <span>{children}</span>
      {onRetry && (
        <button type="button" className="secondary sm" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

/** 柱状图 x 轴标签的间隔：最多显示约 10 个，保证不重叠。 */
export function barLabelStep(count: number) {
  return Math.max(1, Math.ceil(count / 10));
}

export type Tone = "ok" | "warn" | "bad" | "off" | "info";

export function StatusDot({ tone, children }: { tone: Tone; children?: ReactNode }) {
  return (
    <span className={`st ${tone}`}>
      <i className={`dot ${tone}`} />
      {children}
    </span>
  );
}

/** value 为 0–100 的百分数；超过 warnAt 变琥珀、超过 badAt 变红。 */
export function Meter({
  value,
  label,
  remaining = false,
  warnAt = 75,
  badAt = 90,
  fill,
}: {
  value: number;
  label?: ReactNode;
  remaining?: boolean;
  warnAt?: number;
  badAt?: number;
  /** 表格里用：格内填充条，数字压在条上 */
  fill?: boolean;
}) {
  const v = Math.max(0, Math.min(100, value));
  const used = remaining ? 100 - v : v;
  const tone = used > badAt ? "bad" : used > warnAt ? "warn" : "";
  return (
    <span className={`meter${fill ? " fill" : ""}`}>
      <span className="bar">
        <i className={tone} style={{ width: `${v}%` }} />
      </span>
      <span className="v">{label ?? `${Math.round(v)}%`}</span>
    </span>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="seg" role="group">
      {options.map((o) => (
        <button key={o.value} type="button" className={o.value === value ? "on" : ""} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`sw${checked ? " on" : ""}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export function SettingsSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="sec">
      <h2>{title}</h2>
      <div className="card">{children}</div>
    </section>
  );
}

export function SettingsRow({ label, desc, children }: { label: ReactNode; desc?: ReactNode; children?: ReactNode }) {
  return (
    <div className="srow">
      <div>
        <div className="srow-lbl">{label}</div>
        {desc && <div className="srow-dsc">{desc}</div>}
      </div>
      {children && <div className="srow-ctl">{children}</div>}
    </div>
  );
}

/** 340px 右侧属性栏。放在 `.split` 里与 `.split-main` 并排；Esc 关闭。 */
export function SidePanel({
  title,
  sub,
  onClose,
  children,
}: {
  title: ReactNode;
  sub?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <>
      <div className="side-panel-mask" onClick={onClose} />
      <aside className="side-panel">
        <div className="side-panel-head">
          <div>
            <h2>{title}</h2>
            {sub && <p>{sub}</p>}
          </div>
          <button type="button" className="iconb" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>
        {children}
      </aside>
    </>
  );
}

// ── Toast：任何地方 toast("已删除", { undo }) ；App 根部挂一个 <Toast />
type ToastItem = { id: number; text: string; undo?: () => void };
let current: ToastItem | null = null;
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<(t: ToastItem | null) => void>();
const emit = () => listeners.forEach((l) => l(current));

export function toast(text: string, opts: { undo?: () => void; ms?: number } = {}) {
  current = { id: ++seq, text, undo: opts.undo };
  emit();
  clearTimeout(timer);
  timer = setTimeout(() => {
    current = null;
    emit();
  }, opts.ms ?? 4000);
}

export function Toast() {
  const [item, setItem] = useState<ToastItem | null>(current);
  useEffect(() => {
    listeners.add(setItem);
    return () => void listeners.delete(setItem);
  }, []);
  if (!item) return null;
  return (
    <div className="toast" role="status" key={item.id}>
      <span>{item.text}</span>
      {item.undo && (
        <button
          type="button"
          onClick={() => {
            item.undo?.();
            current = null;
            emit();
          }}
        >
          撤销
        </button>
      )}
    </div>
  );
}

// ── 就地编辑：点值弹出选项，选中即调用 onChange；失败时 toast 报错并保持原值
export type InlineOption = { value: string; label: ReactNode; hint?: ReactNode; disabled?: boolean };
export function InlineSelect({
  value,
  options,
  onChange,
  display,
  footer,
  disabled,
}: {
  value: string;
  options: InlineOption[];
  onChange: (value: string) => void | Promise<unknown>;
  display?: ReactNode;
  footer?: ReactNode;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const current = options.find((o) => o.value === value);
  const pick = async (v: string) => {
    setOpen(false);
    if (v === value) return;
    setBusy(true);
    try {
      await onChange(v);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), { ms: 8000 });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="inline-select" ref={ref}>
      <button type="button" className="inline-select-value" disabled={disabled || busy} onClick={() => setOpen((o) => !o)}>
        <span>{busy ? "保存中…" : display ?? current?.label ?? value}</span>
        {!disabled && <span className="inline-select-chev" aria-hidden>▾</span>}
      </button>
      {open && (
        <div className="inline-select-menu" role="listbox">
          {options.map((o) => (
            <button
              type="button"
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              className={o.value === value ? "on" : ""}
              disabled={o.disabled}
              onClick={() => void pick(o.value)}
            >
              <span>{o.label}</span>
              {o.hint && <small>{o.hint}</small>}
            </button>
          ))}
          {footer && <div className="inline-select-foot">{footer}</div>}
        </div>
      )}
    </div>
  );
}

/** 点一下复制，悬停显示「点击复制」。用于 ID、地址、会话号。 */
export function Copyable({ text, children, mono = true }: { text: string; children?: ReactNode; mono?: boolean }) {
  return (
    <button
      type="button"
      className={`copyable${mono ? " mono" : ""}`}
      title="点击复制"
      onClick={async (e) => {
        e.stopPropagation();
        toast((await copyText(text)) ? "已复制" : "复制失败，请手动选中复制");
      }}
    >
      {children ?? text}
    </button>
  );
}

/** 相对时间（刚刚 / 5 分钟前 / 昨天 14:02 / 10-12），悬停看完整时间。 */
export function RelTime({ value, empty = "—" }: { value?: string | number | null; empty?: string }) {
  if (value === null || value === undefined || value === "") return <span className="faint">{empty}</span>;
  const d = new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  if (Number.isNaN(d.getTime())) return <span>{String(value)}</span>;
  return <span title={d.toLocaleString("zh-CN", { hour12: false })}>{relTime(d)}</span>;
}

export function relTime(d: Date, now = new Date()): string {
  const s = Math.round((now.getTime() - d.getTime()) / 1000);
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  // 节点和浏览器时钟差几秒时心跳会落在「未来」，一分钟以内照样算刚刚
  if (s < -60) return d.toLocaleString("zh-CN", { hour12: false });
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86400000);
  if (days === 0) return `今天 ${hm}`;
  if (days === 1) return `昨天 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
  return d.toLocaleDateString("zh-CN");
}

/** 记住页面上的筛选、视图选择（localStorage，按 key 区分）。 */
export function usePersistedState<T>(key: string, initial: T): [T, (v: T) => void] {
  const full = `awb-admin:${key}`;
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(full);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = (next: T) => {
    setV(next);
    try {
      localStorage.setItem(full, JSON.stringify(next));
    } catch {
      /* 隐私模式写不进就只在内存里 */
    }
  };
  return [v, set];
}

// ── 信息层次：分区卡（卡头在卡内）、字段网格（标签在上值在下）、指标带
/** 页面里的一块：一张分区卡，卡头是标题 + 灰字说明 + 右侧操作，下面是卡体。plain=true 时不包卡片（内容自己是卡片网格）。 */
export function Section({
  title,
  desc,
  actions,
  children,
  plain,
  flush,
  className = "",
}: {
  title?: ReactNode;
  desc?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  plain?: boolean;
  /** 卡片无内边距（里面直接放表格 / 列表） */
  flush?: boolean;
  className?: string;
}) {
  const head = (title || actions) && (
    <header className="section-head">
      <div className="section-title">
        {title && <h2>{title}</h2>}
        {desc && <p>{desc}</p>}
      </div>
      {actions && <div className="section-actions">{actions}</div>}
    </header>
  );
  if (plain)
    return (
      <section className={`section plain ${className}`}>
        {head}
        {children}
      </section>
    );
  return (
    <section className={`section card ${className}`}>
      {head}
      <div className={`section-card${flush ? " flush" : ""}`}>{children}</div>
    </section>
  );
}

/** 卡片网格：一个对象一张卡，自动排列；min 是单卡最小宽度。对象少时卡片拉宽铺满一行。 */
export function CardGrid({ children, min = 300 }: { children: ReactNode; min?: number }) {
  return (
    <div className="card-grid" style={{ gridTemplateColumns: `repeat(auto-fit, minmax(min(${min}px, 100%), 1fr))` }}>
      {children}
    </div>
  );
}

/** 卡片墙里的分段标题：状态点、名称、计数和分隔线。 */
export function GroupTitle({ tone, title, count }: { tone?: Tone; title: ReactNode; count?: ReactNode }) {
  return (
    <div className="group-title">
      {tone && <i className={`dot ${tone}`} />}
      <b>{title}</b>
      {count != null && <span className="n">{count}</span>}
      <span className="ln" />
    </div>
  );
}

/** 环形占比：value 为 0–100；中间写 label（默认百分数）。 */
export function Ring({ value, label, size = 42, tone }: { value: number; label?: ReactNode; size?: number; tone?: Tone }) {
  const v = Math.max(0, Math.min(100, value));
  const r = 15.5;
  const c = 2 * Math.PI * r;
  const t = tone ?? (v > 90 ? "bad" : v > 75 ? "warn" : "ok");
  return (
    <span className={`ring ${t}`} style={{ width: size, height: size }}>
      <svg viewBox="0 0 36 36" aria-hidden>
        <circle cx="18" cy="18" r={r} className="ring-track" />
        <circle cx="18" cy="18" r={r} className="ring-fill" strokeDasharray={`${(v / 100) * c} ${c}`} />
      </svg>
      {label !== undefined && <span className="ring-l">{label}</span>}
    </span>
  );
}

/** 分段条：几种状态各占多少，下面一行带色点的图例。 */
export function SegBar({ parts }: { parts: { key: string; label: ReactNode; value: number; tone: Tone }[] }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  return (
    <div className="segbar">
      <div className="segbar-bar">
        {total > 0 ? parts.filter((p) => p.value > 0).map((p) => <i key={p.key} className={p.tone} style={{ flexGrow: p.value }} />) : <i className="off" style={{ flexGrow: 1 }} />}
      </div>
      <div className="segbar-legend">
        {parts.map((p) => (
          <span key={p.key} className={p.value ? "" : "zero"}>
            <i className={`dot ${p.tone}`} />
            {p.label} <b>{p.value}</b>
          </span>
        ))}
      </div>
    </div>
  );
}

/** 字段网格：每个 Field 标签在上、值在下，自动排列，不画线。 */
export function Fields({ children, min = 160 }: { children: ReactNode; min?: number }) {
  return (
    <dl className="fields" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))` }}>
      {children}
    </dl>
  );
}

export function Field({ label, children, hint, strong, wide }: { label: ReactNode; children: ReactNode; hint?: ReactNode; strong?: boolean; wide?: boolean }) {
  return (
    <div className={`field${wide ? " wide" : ""}`}>
      <dt>{label}</dt>
      <dd className={strong ? "strong" : undefined}>{children}</dd>
      {hint && <dd className="field-hint">{hint}</dd>}
    </div>
  );
}

/** 指标卡一组：一格一张卡，一行最多 4 张（5 张时一行 5 张）；放页头下面。 */
export function Stats({ children }: { children: ReactNode }) {
  const n = Children.toArray(children).filter(Boolean).length;
  return <div className="stats" style={{ ["--cols" as string]: Math.min(n, n === 5 ? 5 : 4) }}>{children}</div>;
}

/** 指标带里的一格：标签、大数字、副行；icon 放在左侧图标块里，viz 是右侧的小图（Ring / 迷你图）。 */
export function Stat({ label, value, unit, sub, icon, viz, tone, meta, onClick }: { label: ReactNode; value: ReactNode; unit?: ReactNode; sub?: ReactNode; icon?: ReactNode; viz?: ReactNode; /** 指标本身有好坏含义时才传：只有琥珀（要留意）、红（有问题）会上色 */ tone?: Tone; /** 标题行右端的小字（如「余 52%」） */ meta?: ReactNode; onClick?: () => void }) {
  const cls = `stat${tone ? ` tone-${tone}` : ""}`;
  const body = (
    <>
      <span className="stat-top">
        {icon && <span className="stat-ic">{icon}</span>}
        <span className="stat-l">{label}</span>
        {meta && <span className="stat-meta">{meta}</span>}
      </span>
      <span className="stat-body">
        <span className="stat-v">
          {/* 数值变了就换 key，重放一次轻跳（styles.css .stat-num） */}
          <span key={String(value)} className="stat-num">{value}</span>
          {unit && <small>{unit}</small>}
        </span>
        {viz && <span className="stat-viz">{viz}</span>}
      </span>
      {sub && <span className="stat-s">{sub}</span>}
    </>
  );
  return onClick ? (
    <button type="button" className={`${cls} stat-btn`} onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** 列表页的工具栏：左边搜索和筛选，右边计数或批量入口。 */
export function Toolbar({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div className="toolbar">
      {children}
      <span className="toolbar-sp" />
      {end}
    </div>
  );
}

/** 详情页顶部的返回链接，指回所属列表页。 */
export function BackLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link className="back-link" to={to}>
      <IconBack />
      <span>{children}</span>
    </Link>
  );
}

/** 详情页的内容容器：单列、限宽，区块之间统一间距。 */
export function DetailPage({ children }: { children: ReactNode }) {
  return <div className="detail-page">{children}</div>;
}

// ── 详情页的「看 / 做」分区：左边主内容，右边属性栏；低频操作收进「⋯」菜单

export type MenuItem = {
  key: string;
  label: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  /** 禁用时写在菜单项下面的原因，不靠悬停提示 */
  reason?: ReactNode;
  danger?: boolean;
  /** 这一项上面画一条分隔线 */
  divider?: boolean;
};

/** 操作菜单。默认是「⋯」图标按钮；传 text 就是带文字的描边按钮。菜单 fixed 定位，放在会裁切的容器里也不会被挡住。 */
export function MoreMenu({ items, label = "更多操作", text, small }: { items: MenuItem[]; label?: string; text?: ReactNode; small?: boolean }) {
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !btn.current?.contains(t)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [pos]);
  const toggle = () => {
    if (pos) return setPos(null);
    const r = btn.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
  };
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`secondary more-btn${text ? "" : " icon"}${small ? " sm" : ""}`}
        aria-label={label}
        title={text ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={!!pos}
        onClick={toggle}
      >
        {text ?? (
          <svg className="ic" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" /></svg>
        )}
      </button>
      {pos && (
        <div ref={menu} className="more-menu" role="menu" style={{ top: pos.top, right: pos.right }}>
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              className={`${item.danger ? "red" : ""}${item.divider ? " div" : ""}`}
              onClick={() => {
                setPos(null);
                item.onClick();
              }}
            >
              <span>{item.label}</span>
              {item.disabled && item.reason && <small>{item.reason}</small>}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/** 详情页正文：左边主内容（页签、表格）；宽屏时属性栏停靠在窗口右边缘、从顶到底，窄屏时落到主内容上方。 */
export function DetailLayout({ children, aside }: { children: ReactNode; aside: ReactNode }) {
  return (
    <div className="detail-cols">
      <div className="detail-main">{children}</div>
      <aside className="detail-aside">{aside}</aside>
    </div>
  );
}

/** 属性栏里的一组：小标题 + 若干 Prop / AsideStat；action 放在小标题右侧（如「详细用量 →」）。 */
export function PropGroup({ title, action, children }: { title?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="prop-group">
      {title && <h3>{title}{action && <span className="prop-group-act">{action}</span>}</h3>}
      <dl>{children}</dl>
    </section>
  );
}

/** 属性栏的一行：左标签右值；值里可放 InlineSelect / InlineText 直接改。 */
export function Prop({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="prop">
      <dt>{label}</dt>
      <dd>
        <div className="prop-v">{children}</div>
        {hint && <div className="prop-hint">{hint}</div>}
      </dd>
    </div>
  );
}

/** 属性栏里的一项指标：标签和数值同一行，下面可带进度条（meter 传 <Meter label="" />）和一行小字；传 onClick 整项可点。 */
export function AsideStat({ label, value, unit, meter, sub, onClick }: { label: ReactNode; value: ReactNode; unit?: ReactNode; meter?: ReactNode; sub?: ReactNode; onClick?: () => void }) {
  const body = (
    <>
      <span className="aside-stat-top"><span>{label}</span><b>{value}{unit && <small>{unit}</small>}</b></span>
      {meter}
      {sub && <span className="aside-stat-sub">{sub}</span>}
    </>
  );
  return onClick ? <button type="button" className="aside-stat" onClick={onClick}>{body}</button> : <div className="aside-stat">{body}</div>;
}

/** 就地改文字：点值变输入框，回车或失焦保存，Esc 取消；失败时 toast 报错并回到原值。 */
export function InlineText({
  value,
  onSave,
  placeholder = "未设置",
  mono,
  disabled,
  className = "",
  display,
}: {
  value: string;
  onSave: (next: string) => void | Promise<unknown>;
  placeholder?: string;
  mono?: boolean;
  disabled?: boolean;
  className?: string;
  /** 非编辑态显示的内容，默认就是 value */
  display?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  // Esc 卸载输入框时浏览器还会补一次 blur，靠这个标记丢掉那次保存
  const cancelled = useRef(false);
  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);
  const commit = async () => {
    if (cancelled.current || busy) return;
    const next = draft.trim();
    if (next === value.trim()) return setEditing(false);
    setBusy(true);
    try {
      await onSave(next);
      setEditing(false);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), { ms: 8000 });
      setDraft(value);
      setEditing(false);
    } finally {
      setBusy(false);
    }
  };
  if (editing)
    return (
      <input
        autoFocus
        className={`inline-text-input${mono ? " mono" : ""} ${className}`}
        value={draft}
        disabled={busy}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") void commit();
          if (e.key === "Escape") {
            cancelled.current = true;
            setDraft(value);
            setEditing(false);
          }
        }}
      />
    );
  return (
    <button type="button" className={`inline-text${mono ? " mono" : ""} ${className}`} disabled={disabled} title={disabled ? undefined : "点击修改"} onClick={() => { cancelled.current = false; setEditing(true); }}>
      {busy ? "保存中…" : display ?? (value || <span className="faint">{placeholder}</span>)}
      {!disabled && <span className="inline-text-pen" aria-hidden>✎</span>}
    </button>
  );
}

/** 详情页顶部的进行中横条：一行状态 + 进度 + 右侧操作，任何页签下都看得到。 */
export function ProgressBanner({ children, percent, actions }: { children: ReactNode; percent?: number | null; actions?: ReactNode }) {
  return (
    <div className="progress-banner" role="status">
      <div className="progress-banner-text">{children}</div>
      {percent != null && (
        <span className="progress-banner-bar">
          <i style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
        </span>
      )}
      {actions && <div className="progress-banner-act">{actions}</div>}
    </div>
  );
}
