import { useAdminRevision } from "./adminEvents";
import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, NavLink, Route, Routes, useNavigate, useSearchParams } from "react-router-dom";
import { getLdapSyncStatus, getNodeDeployment, listNodes, listOperators, listTeamSpaces, rpc } from "./api";
import { useAuth } from "./auth";
import { Toast } from "./components/ui";
import {
  IconBox,
  IconFile,
  IconGauge,
  IconHome,
  IconLayers,
  IconLogout,
  IconMoon,
  IconSearch,
  IconServer,
  IconSettings,
  IconShield,
  IconSpark,
  IconSun,
  IconUpload,
  IconUsage,
  IconIdCard,
  IconUsers,
} from "./icons";
import { toggleTheme } from "./theme";
import ClientReleasesPage from "./pages/ClientReleasesPage";
import CompliancePage from "./pages/CompliancePage";
import LdapDirectoryPage from "./pages/LdapDirectoryPage";
import LoginPage from "./pages/LoginPage";
import LogsPage from "./pages/LogsPage";
import ModelGroupsPage from "./pages/ModelGroupsPage";
import ModelsPage from "./pages/ModelsPage";
import NodeDetailPage from "./pages/NodeDetailPage";
import NodeUpgradePage from "./pages/NodeUpgradePage";
import OperatorDetailPage from "./pages/OperatorDetailPage";
import OperatorsPage from "./pages/OperatorsPage";
import OverviewPage from "./pages/OverviewPage";
import QuotasPage from "./pages/QuotasPage";
import ResourcesPage from "./pages/ResourcesPage";
import SettingsPage from "./pages/SettingsPage";
import SpacePage from "./pages/space/SpacePage";
import TeamSpacesPage from "./pages/TeamSpacesPage";
import UsagePage from "./pages/UsagePage";

/** 空间清理：磁盘 + 扫帚线。 */
function IconSpace() {
  return (
    <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <ellipse cx="12" cy="6" rx="7" ry="2.5" />
      <path d="M5 6v6c0 1.4 3.1 2.5 7 2.5" />
      <path d="M19 6v4" />
      <path d="M15 21l5-5" />
      <path d="M14 15l5 5" />
    </svg>
  );
}

/** 团队空间：四宫格。 */
function IconTeamSpace() {
  return (
    <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="4" y="4" width="7" height="7" rx="1.5" />
      <rect x="13" y="4" width="7" height="7" rx="1.5" />
      <rect x="4" y="13" width="7" height="7" rx="1.5" />
      <rect x="13" y="13" width="7" height="7" rx="1.5" />
    </svg>
  );
}

type NavItem = { to: string; label: string; icon: ReactNode; badge?: "nodes" | "compliance" | "ldap" };
const NAV: { title?: string; items: NavItem[] }[] = [
  { items: [{ to: "/overview", label: "概览", icon: <IconHome /> }] },
  {
    title: "人员与算力",
    items: [
      { to: "/operators", label: "账号", icon: <IconUsers /> },
      { to: "/domain-accounts", label: "域账号", icon: <IconIdCard />, badge: "ldap" },
      { to: "/teams", label: "团队空间", icon: <IconTeamSpace /> },
      { to: "/nodes", label: "节点", icon: <IconServer />, badge: "nodes" },
      { to: "/space", label: "空间清理", icon: <IconSpace /> },
      { to: "/upgrades", label: "引擎与升级", icon: <IconUpload /> },
    ],
  },
  {
    title: "模型",
    items: [
      { to: "/models", label: "模型目录", icon: <IconSpark /> },
      { to: "/model-groups", label: "模型分组", icon: <IconLayers /> },
      { to: "/quotas", label: "额度", icon: <IconGauge /> },
    ],
  },
  {
    title: "观测",
    items: [
      { to: "/usage", label: "用量", icon: <IconUsage /> },
      { to: "/compliance", label: "合规审查", icon: <IconShield />, badge: "compliance" },
      { to: "/logs", label: "日志", icon: <IconFile /> },
    ],
  },
  {
    title: "发布与系统",
    items: [
      { to: "/client-releases", label: "客户端发版", icon: <IconBox /> },
      { to: "/settings", label: "平台设置", icon: <IconSettings /> },
    ],
  },
];
const NAV_FLAT = NAV.flatMap((g) => g.items);

type Hit = { key: string; group: string; label: string; sub?: string; to: string; icon: ReactNode };

function Palette({ onClose }: { onClose: () => void }) {
  const { token } = useAuth();
  const nav = useNavigate();
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const [people, setPeople] = useState<Hit[]>([]);
  const listRef = useRef<HTMLDivElement>(null);

  // 打开时才拉账号 / 团队空间 / 节点；失败就只剩页面入口，不弹错。
  useEffect(() => {
    if (!token) return;
    let alive = true;
    Promise.allSettled([listOperators(token), listNodes(token), listTeamSpaces(token)]).then(([ops, nodes, spaces]) => {
      if (!alive) return;
      const out: Hit[] = [];
      if (ops.status === "fulfilled")
        for (const o of ops.value)
          out.push({
            key: `op:${o.id}`,
            group: "账号",
            label: o.username,
            sub: o.display_name || undefined,
            to: `/operators/${encodeURIComponent(o.id)}`,
            icon: <IconUsers />,
          });
      if (spaces.status === "fulfilled")
        for (const sp of spaces.value)
          out.push({
            key: `space:${sp.id}`,
            group: "团队空间",
            label: sp.name,
            sub: sp.owners.map((o) => o.name).join("、") || undefined,
            to: `/teams/${encodeURIComponent(sp.id)}`,
            icon: <IconTeamSpace />,
          });
      if (nodes.status === "fulfilled")
        for (const n of nodes.value)
          out.push({
            key: `node:${n.id}`,
            group: "节点",
            label: n.name,
            sub: n.public_url || undefined,
            to: `/nodes/${encodeURIComponent(n.id)}`,
            icon: <IconServer />,
          });
      setPeople(out);
    });
    return () => {
      alive = false;
    };
  }, [token]);

  const hits = useMemo(() => {
    const all: Hit[] = [
      ...NAV_FLAT.map((n) => ({ key: n.to, group: "页面", label: n.label, to: n.to, icon: n.icon })),
      ...people,
    ];
    const s = q.trim().toLowerCase();
    const f = s ? all.filter((h) => `${h.label} ${h.sub || ""}`.toLowerCase().includes(s)) : all;
    return f.slice(0, 60);
  }, [q, people]);

  useEffect(() => setIdx(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(".mi.on")?.scrollIntoView({ block: "nearest" });
  }, [idx]);

  const run = (h?: Hit) => {
    if (!h) return;
    onClose();
    nav(h.to);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIdx((i) => Math.min(i + 1, hits.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(hits[idx]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  let lastGroup = "";
  return (
    <div className="pal-backdrop" onMouseDown={onClose}>
      <div className="palette" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
          placeholder="搜索页面、账号、团队空间、节点…"
          autoComplete="off"
          spellCheck={false}
        />
        <div className="pal-list" ref={listRef}>
          {hits.length === 0 && <div className="pal-empty">没有匹配项</div>}
          {hits.map((h, i) => {
            const head = h.group !== lastGroup ? <div className="pal-group">{h.group}</div> : null;
            lastGroup = h.group;
            return (
              <div key={h.key}>
                {head}
                <button
                  type="button"
                  className={`mi${i === idx ? " on" : ""}`}
                  onMouseMove={() => setIdx(i)}
                  onClick={() => run(h)}
                >
                  {h.icon}
                  {h.label}
                  {h.sub && <span>{h.sub}</span>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** 侧栏角标：待处理的节点部署（琥珀点）、近 7 天合规命中数、域账号待处理数。拿不到就不显示。 */
function useBadges(token: string | null) {
  const [pending, setPending] = useState(0);
  const [hits, setHits] = useState(0);
  const [ldapTodo, setLdapTodo] = useState(0);
  const deploymentRevision = useAdminRevision(token, "node-deployments");
  const ldapRevision = useAdminRevision(token, "ldap");
  const complianceRevision = useAdminRevision(token, "compliance");
  const [complianceAge, setComplianceAge] = useState(0);
  useEffect(() => {
    if (!token || !hits) return;
    // 近 7 天统计即便没有新记录，也会随旧记录移出时间窗减少。
    const timer = setTimeout(() => setComplianceAge((age) => age + 1), 60_000);
    return () => clearTimeout(timer);
  }, [token, hits, complianceAge]);
  useEffect(() => {
    if (!token) return;
    let alive = true;
    void getNodeDeployment(token).then((r) => {
      if (alive) setPending(r.jobs.filter(j => !["succeeded", "cleaned", "stopped"].includes(j.status)).length);
    }, () => {});
    return () => { alive = false; };
  }, [token, deploymentRevision]);
  useEffect(() => {
    if (!token) return;
    let alive = true;
    void getLdapSyncStatus(token).then((s) => {
      if (alive) setLdapTodo(s.enabled ? s.pending : 0);
    }, () => {});
    return () => { alive = false; };
  }, [token, ldapRevision]);
  useEffect(() => {
    if (!token) return;
    let alive = true;
    void rpc<{ per_operator?: { recent_hits: number }[] }>(token, "admin_compliance_overview", { days: 7 }).then(
      (d) => { if (alive) setHits((d.per_operator || []).reduce((a, r) => a + (r.recent_hits || 0), 0)); },
      () => {},
    );
    return () => { alive = false; };
  }, [token, complianceRevision, complianceAge]);
  return { pending, hits, ldapTodo };
}

function Shell({ children }: { children: ReactNode }) {
  const { token, logout } = useAuth();
  const [palette, setPalette] = useState(false);
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark" ||
    (!document.documentElement.dataset.theme && window.matchMedia("(prefers-color-scheme: dark)").matches));
  const { pending, hits, ldapTodo } = useBadges(token);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="app">
      <aside className="side">
        <div className="brand">
          <img className="logo" src="/admin/favicon.svg" alt="" />
          <span className="brand-name">
            <span>Kwork</span>
            <span className="brand-sub">管理端</span>
          </span>
        </div>
        {NAV.map((g, gi) => (
          <nav className="grp" key={gi}>
            {g.title && <div className="grp-t">{g.title}</div>}
            {g.items.map((n) => (
              <NavLink key={n.to} to={n.to} title={n.label} className={({ isActive }) => `nav${isActive ? " on" : ""}`}>
                {n.icon}
                <span className="nav-l">{n.label}</span>
                {n.badge === "nodes" && pending > 0 && <i className="pip" title={`${pending} 个节点部署需要处理`} />}
                {n.badge === "compliance" && hits > 0 && <span className="n" title={`近 7 天 ${hits} 次合规命中`}>{hits}</span>}
                {n.badge === "ldap" && ldapTodo > 0 && <span className="n" title={`${ldapTodo} 个账号待确认匹配或对不上域账号`}>{ldapTodo}</span>}
              </NavLink>
            ))}
          </nav>
        ))}
      </aside>
      <main className="main">
        <div className="topbar">
          <button type="button" className="find" title="搜索（Ctrl K）" aria-label="搜索" onClick={() => setPalette(true)}>
            <IconSearch />
            <span className="find-l">搜索页面、账号、团队空间、节点…</span>
            <kbd>Ctrl K</kbd>
          </button>
          <span className="topbar-sp" />
          <button
            type="button"
            className="top-btn"
            aria-label="切换外观"
            title="切换外观"
            onClick={() => setDark(toggleTheme() === "dark")}
          >
            {dark ? <IconSun /> : <IconMoon />}
          </button>
          <button type="button" className="top-btn" aria-label="退出登录" title="退出登录" onClick={logout}>
            <IconLogout />
          </button>
          <span className="ava top-ava" title="Admin · 管理员">A</span>
        </div>
        {children}
      </main>
      {palette && <Palette onClose={() => setPalette(false)} />}
      <Toast />
    </div>
  );
}

function Private({ children }: { children: ReactNode }) {
  const { token } = useAuth();
  if (!token) return <Navigate to="/login" replace />;
  return <Shell>{children}</Shell>;
}

const page = (el: ReactNode) => <Private>{el}</Private>;

/** 老链接 /models?section=groups|quota 分别落到新页面。 */
function ModelsRoute() {
  const [params] = useSearchParams();
  const section = params.get("section");
  if (section === "groups") return <Navigate to="/model-groups" replace />;
  if (section === "quota") return <Navigate to="/quotas" replace />;
  return page(<ModelsPage />);
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/" element={<Navigate to="/overview" replace />} />
      <Route path="/overview" element={page(<OverviewPage />)} />
      <Route path="/operators" element={page(<OperatorsPage />)} />
      <Route path="/operators/:name" element={page(<OperatorDetailPage />)} />
      <Route path="/domain-accounts" element={page(<LdapDirectoryPage />)} />
      <Route path="/teams" element={page(<TeamSpacesPage />)} />
      <Route path="/teams/:spaceId" element={page(<TeamSpacesPage />)} />
      <Route path="/nodes" element={page(<ResourcesPage />)} />
      <Route path="/nodes/:nodeId" element={page(<NodeDetailPage />)} />
      <Route path="/resources" element={<Navigate to="/nodes" replace />} />
      <Route path="/space" element={page(<SpacePage />)} />
      <Route path="/upgrades" element={page(<NodeUpgradePage />)} />
      <Route path="/node-upgrades" element={<Navigate to="/upgrades" replace />} />
      <Route path="/models" element={<ModelsRoute />} />
      <Route path="/model-groups" element={page(<ModelGroupsPage />)} />
      <Route path="/quotas" element={page(<QuotasPage />)} />
      <Route path="/usage" element={page(<UsagePage />)} />
      <Route path="/compliance" element={page(<CompliancePage />)} />
      <Route path="/logs" element={page(<LogsPage />)} />
      {/* 旧入口并入「日志」页，保留重定向免得书签/外链失效。 */}
      <Route path="/client-logs" element={<Navigate to="/logs" replace />} />
      <Route path="/service-logs" element={<Navigate to="/logs" replace />} />
      <Route path="/client-releases" element={page(<ClientReleasesPage />)} />
      <Route path="/settings" element={page(<SettingsPage />)} />
      <Route path="*" element={<Navigate to="/overview" replace />} />
    </Routes>
  );
}
