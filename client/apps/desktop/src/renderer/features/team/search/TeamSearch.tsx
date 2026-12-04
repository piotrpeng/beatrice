/**
 * Team 布局的命令面板（照 Multica search-trigger / search-command）：侧栏顶部的入口按钮 + Cmd/Ctrl-K 弹层。
 * 组的顺序：页面、命令、视图、成员、数字员工、小队、自动化、团队空间（切换）、项目、任务、已取消；
 * 空查询时是「新建」组（新建任务、和数字员工对话，行尾带快捷键）和混排的「最近」（任务、项目、数字员工、自动化，行尾写类型）。
 * 照 Multica 的范围前缀：`>` 只列命令和页面，`#` 只搜任务，`@` 只搜成员、数字员工和小队；底栏常驻按键提示。
 * 页面、命令、成员、数字员工、小队、自动化、团队空间在本地匹配（显示名包含，或别名前缀命中；成员照 Multica matchesMember，选中进成员详情）；
 * 项目和任务搜 `GET /team/v1/spaces/{id}/search?q=`；服务端结果回来前，先在内存里的任务目录、项目列表上按编号 / 标题秒出
 * （`localSearch.ts`，偏离 Multica 的本地索引，见 ADR-0024 第 44 条）。
 * 结果里命中词标黄（照 Multica HighlightText）；任务行尾带负责人头像，命中描述 / 评论的片段前带文档 / 评论图标。
 * ↑↓ 选择、回车执行、Esc 关闭；Ctrl/Cmd + 点击或回车把任务开在独立窗口（Multica 是开新标签页）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronsDownUp, ChevronsUpDown, Clock, Copy, FileText, Layers, Link2, MessageCircle, MessageSquare, Monitor, Moon, Plus, Search, SquarePen, Sun, Users, Zap, type LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Spinner } from '@/components/ui/spinner';
import { SessionOrdinalBadgeKbd } from '@/features/cc-agent/sidebar/sessionOrdinalBadges';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { useTheme, type Theme } from '@/hooks/useTheme';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, qs, teamApi } from '../api';
import { canToggleFloatingChat, isAskDockOpen, setFloatingChatOpen } from '../chat/floatingChatStore';
import { movePicker, pickerStep } from '../components/pickerKeys';
import { matchesPinyin } from '../employees/activity';
import { employeeApi, type SpaceMember } from '../employees/types';
import { BUILTIN_VIEWS } from '../issue-views/builtinViews';
import { CreateIssueDialog } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { foldAllThreads, unfoldAllThreads } from '../issues/detail/threadFold';
import { StatusIcon } from '../issues/icons';
import type { StatusCategory } from '../issues/types';
import { ActorFace } from '../avatar/ActorAvatar';
import { prefillNewChat } from '../chat/newChatDraft';
import { teamPath, teamSettingsPath } from '../nav';
import { NAV_ROW_CLASS, UnreadBadge } from '../NavBits';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';
import { useSpaceActors } from '../projects/model';
import { ProjectIcon } from '../projects/pickers';
import { teamQueryClient } from '../query/client';
import { autopilotListOptions, savedViewsOptions } from '../query/pageQueries';
import { employeeListOptions, projectListOptions, searchCatalogOptions, squadListOptions } from '../query/queries';
import { useTeamShortcut } from '../useTeamShortcut';
import type { TeamSpace } from '../useTeamSpaces';
import { searchLocalIssues, searchLocalProjects } from './localSearch';
import { recentItems, type RecentIssue, type RecentItem } from './recent';

export interface SearchPage {
  page: string;
  /** `team:nav.<label>` */
  label: string;
  icon: LucideIcon;
}

interface IssueHit {
  id: string;
  identifier: string;
  title: string;
  status_category?: string | null;
  assignee_type?: string | null;
  assignee_id?: string | null;
  matched_description_snippet?: string;
  matched_comment_snippet?: string;
}

interface ProjectHit {
  id: string;
  title: string;
  icon: string;
  status: string;
  matched_snippet?: string;
}

export interface SearchResult {
  issues: IssueHit[];
  projects: ProjectHit[];
}

interface Item {
  key: string;
  group: string;
  label: string;
  hint?: string;
  /** 命中描述 / 评论的片段，前面带各自的图标 */
  snippets?: { kind: 'description' | 'comment'; text: string }[];
  icon?: ReactNode;
  trailing?: ReactNode;
  /** 上一次查询留下的结果：照画但不能选，免得回车跳到已经打过去的结果 */
  disabled?: boolean;
  run: () => void;
  /** Ctrl/Cmd + 点击或回车：开在独立窗口（只有任务有） */
  openWindow?: () => void;
  /** 行尾的快捷键（显示形，如 `C`、`Ctrl+J`、`⌘J`） */
  shortcut?: string;
}

/** 照 Multica 的范围前缀：`>` 只列命令和页面，`#` 只搜任务，`@` 只搜成员、数字员工和小队 */
export type SearchScope = 'commands' | 'issues' | 'people' | null;
const SCOPE_PREFIX: Record<string, Exclude<SearchScope, null>> = { '>': 'commands', '#': 'issues', '@': 'people' };

export function parseQuery(query: string): { scope: SearchScope; text: string } {
  const head = query.trimStart();
  const scope = SCOPE_PREFIX[head[0] ?? ''] ?? null;
  return { scope, text: (scope ? head.slice(1) : query).trim() };
}

/** 照 Multica MAX_RECENT */
const RECENT_LIMIT = 8;

/** 页面的别名（照 Multica PAGE_KEYWORDS），前缀匹配。 */
const PAGE_KEYWORDS: Record<string, string[]> = {
  inbox: ['inbox', 'notifications', '收件箱', '通知'],
  'my-issues': ['my', 'issues', 'assigned', 'mine', '我的', '任务'],
  chat: ['chat', 'messages', 'conversation', '聊天', '消息', '对话'],
  issues: ['issues', 'tasks', 'bugs', '任务'],
  projects: ['projects', 'kanban', '项目'],
  autopilots: ['autopilot', 'autopilots', 'automation', 'schedule', 'cron', 'webhook', '自动化', '定时'],
  employees: ['employees', 'agents', 'bots', 'ai', '数字员工', '员工', '智能体'],
  squads: ['squads', 'teams', '小队', '团队'],
  skills: ['skills', 'library', '技能'],
  usage: ['usage', 'analytics', 'stats', 'metrics', '统计', '分析', '用量'],
  settings: ['settings', 'config', 'preferences', '设置', '配置'],
};
const SPACE_KEYWORDS = ['switch', 'workspace', 'space', '切换', '团队空间'];
/** 照 Multica：至少 3 个字母、是这几个词的前缀时列出全部成员（另加中文「成员」） */
const ALL_MEMBERS_KEYWORDS = ['members', 'people', 'users', 'team'];
const MEMBER_LIMIT = 10;
/** 数字员工、小队、自动化各列几条 */
const OBJECT_LIMIT = 10;

/** 照 Multica matchesMember：名字或用户名（Multica 是邮箱）包含，3 个字母起也认角色前缀 */
export function matchesMember(m: SpaceMember, q: string): boolean {
  return (
    (m.display_name || m.username).toLowerCase().includes(q) ||
    matchesPinyin(m.display_name || m.username, q) ||
    m.username.toLowerCase().includes(q) ||
    (q.length >= 3 && m.role.startsWith(q))
  );
}

export function filterMembers(members: SpaceMember[], query: string): SpaceMember[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const all = (q.length >= 3 && ALL_MEMBERS_KEYWORDS.some((k) => k.startsWith(q))) || '成员'.startsWith(q);
  return members.filter((m) => m.kind !== 'ai' && (all || matchesMember(m, q))).slice(0, MEMBER_LIMIT);
}

/** 照 Multica matchesRow：显示名任意位置包含，别名只认前缀。 */
export function matchesRow(label: string, keywords: string[], q: string): boolean {
  return label.toLowerCase().includes(q) || keywords.some((k) => k.startsWith(q)) || matchesPinyin(label, q);
}

function viewScore(label: string, query: string, listViews: boolean): number {
  const name = label.toLowerCase();
  if (name === query) return 4;
  if (name.startsWith(query)) return 3;
  if (matchesRow(label, [], query)) return 2;
  return listViews ? 1 : 0;
}

/** 照 Multica HighlightText：整串查询命中标黄，多个词时每个词也各自标黄；大小写不敏感。 */
export function splitHighlight(text: string, query: string): { text: string; hit: boolean }[] {
  const q = query.trim();
  if (!q) return [{ text, hit: false }];
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [escape(q)];
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length > 1) for (const term of terms) if (!patterns.includes(escape(term))) patterns.push(escape(term));
  const regex = new RegExp(`(${patterns.join('|')})`, 'gi');
  const parts: { text: string; hit: boolean }[] = [];
  let last = 0;
  for (const m of text.matchAll(regex)) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index), hit: false });
    parts.push({ text: m[0], hit: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), hit: false });
  return parts.length ? parts : [{ text, hit: false }];
}

function Highlight({ text, query }: { text: string; query: string }) {
  return (
    <>
      {splitHighlight(text, query).map((part, i) =>
        part.hit ? (
          <mark key={i} className="rounded-sm bg-search-match-bg text-search-match-fg">
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      )}
    </>
  );
}

/** 负责人头像：和其他页面一样按 id 从团队字典取 */
function AssigneeFace({ type, id }: { type?: string | null; id?: string | null }) {
  if (!type || !id) return null;
  return <ActorFace type={type} id={id} />;
}

const isCancelled = (category?: string | null) => category === 'closed';
const isIssueDirectHit = (i: IssueHit, q: string) =>
  i.identifier.toLowerCase() === q || i.title.trim().toLowerCase() === q || (/^\d+$/.test(q) && i.identifier.endsWith(`-${q}`));

/** 照 Multica partitionAggregatedSearchResults：未取消的项目 → 未取消的任务 → 已取消（项目再任务）；直接命中的不降。 */
export function partitionResults(r: SearchResult, query: string) {
  const q = query.trim().toLowerCase();
  const demoteIssue = (i: IssueHit) => isCancelled(i.status_category) && !isIssueDirectHit(i, q);
  const demoteProject = (p: ProjectHit) => p.status === 'cancelled' && p.title.trim().toLowerCase() !== q;
  return {
    projects: r.projects.filter((p) => !demoteProject(p)),
    issues: r.issues.filter((i) => !demoteIssue(i)),
    cancelledProjects: r.projects.filter(demoteProject),
    cancelledIssues: r.issues.filter(demoteIssue),
  };
}

const ICON = 'h-4 w-4 shrink-0 text-[var(--text-tertiary)]';

/** 快捷键显示形拆成一个个键帽：`Ctrl+J` → Ctrl、J；mac 的 `⌘J` → ⌘、J */
export function splitKeys(label: string): string[] {
  if (label.length > 1 && label.includes('+')) return label.split('+');
  const mac = label.match(/^([⌃⌥⇧⌘]+)(.+)$/);
  return mac ? [...mac[1], mac[2]] : [label];
}

/** 键帽（照 Multica ShortcutKeycaps / Kbd）：纯视觉提示，读屏不念 */
function Keycaps({ keys }: { keys: string[] }) {
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center gap-0.5">
      {keys.map((k, i) => (
        <kbd
          key={i}
          className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-[var(--border-default)] bg-[var(--surface-chip)] px-1 font-sans text-[11px] leading-none text-[var(--text-tertiary)]"
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}

function Hint({ keys, children }: { keys: string[]; children: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <Keycaps keys={keys} />
      <span>{children}</span>
    </span>
  );
}

/** 行尾的类型（「最近」里混排时用） */
function TypeHint({ children }: { children: ReactNode }) {
  return <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{children}</span>;
}

/** 新建任务弹窗，建好提示「已创建 · 查看」、留在当前页（命令面板和左侧导航「新建任务」共用）。 */
export function NewIssueDialog({ spaceId, onClose }: { spaceId: string; onClose: () => void }) {
  const onCreated = useIssueCreatedToast(spaceId);
  return (
    <CreateIssueDialog spaceId={spaceId} open onOpenChange={(v) => !v && onClose()} onCreated={onCreated} />
  );
}

function NewProjectDialog({ spaceId, onClose }: { spaceId: string; onClose: () => void }) {
  const navigate = useNavigate();
  const { actors } = useSpaceActors(spaceId);
  return (
    <CreateProjectDialog
      open
      onOpenChange={(v) => !v && onClose()}
      spaceId={spaceId}
      actors={actors}
      onCreated={(p) => navigate(teamPath(spaceId, `projects/${p.id}`))}
    />
  );
}

export function TeamSearch({
  spaceId,
  pages,
  spaces = [],
  unread = {},
}: {
  spaceId: string;
  pages: SearchPage[];
  /** 我加入的团队空间（切换用） */
  spaces?: TeamSpace[];
  unread?: Record<string, number>;
}) {
  const { t } = useTranslation('team');
  const tp = useTranslation('teamProjects').t;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<{ query: string; failed?: boolean } & SearchResult>({ query: '', issues: [], projects: [] });
  const [active, setActive] = useState(0);
  const [creating, setCreating] = useState<'issue' | 'project' | null>(null);
  const [members, setMembers] = useState<SpaceMember[]>([]);

  useTeamShortcut('team-search', () => setOpen((v) => !v));
  // 进空间先把任务目录拉好，第一次打开面板就能秒出；之后任务的实时事件把它标过期，开着面板时才重取
  useEffect(() => void teamQueryClient.prefetchQuery(searchCatalogOptions(spaceId)), [spaceId]);
  const catalog = useQuery({ ...searchCatalogOptions(spaceId), enabled: open }, teamQueryClient).data;
  const projectList = useQuery({ ...projectListOptions(spaceId), enabled: open }, teamQueryClient).data;
  const employeeList = useQuery({ ...employeeListOptions(spaceId), enabled: open }, teamQueryClient).data;
  const squadList = useQuery({ ...squadListOptions(spaceId), enabled: open }, teamQueryClient).data;
  const autopilotList = useQuery({ ...autopilotListOptions(spaceId), enabled: open }, teamQueryClient).data;
  const savedViews = useQuery({ ...savedViewsOptions(spaceId, 'all'), enabled: open }, teamQueryClient).data;
  const searchKey = useAppShortcutDisplay('team-search');
  const newIssueKey = useAppShortcutDisplay('team-new-issue');
  const chatKey = useAppShortcutDisplay('team-toggle-chat');
  const { scope, text } = parseQuery(query);
  /** 只有不带前缀和 `#` 要问服务端 */
  const serverText = scope === null || scope === 'issues' ? text : '';

  useEffect(() => {
    if (!open || !serverText) return setResults({ query: '', issues: [], projects: [] });
    let alive = true;
    const timer = setTimeout(() => {
      teamApi
        .get<SearchResult>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/search${qs({ q: serverText })}`)
        .then((r) => alive && setResults({ query: serverText, issues: r?.issues ?? [], projects: r?.projects ?? [] }))
        .catch(() => alive && setResults({ query: serverText, issues: [], projects: [], failed: true }));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, serverText, spaceId]);

  // 成员在本地匹配：开始输入时取一次名册（空查询不问服务端）
  const wantMembers = open && text !== '' && (scope === null || scope === 'people');
  useEffect(() => {
    if (!wantMembers) return;
    let alive = true;
    void (async () => {
      let list: unknown = [];
      try {
        list = await employeeApi.members(spaceId);
      } catch {
        // 取不到就不列成员
      }
      if (alive) setMembers(Array.isArray(list) ? list : []);
    })();
    return () => {
      alive = false;
    };
  }, [wantMembers, spaceId]);

  const close = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  };

  const items = useMemo<Item[]>(() => {
    if (!open) return [];
    const q = text.toLowerCase();
    const go = (page: string) => () => navigate(page === 'settings' ? teamSettingsPath(spaceId) : teamPath(spaceId, page));
    const recent = recentItems(spaceId);
    const issueId = pathname.match(/\/issues\/([^/]+)$/)?.[1];
    const current = issueId
      ? recent.find((i): i is RecentIssue => i.type === 'issue' && i.id === decodeURIComponent(issueId))
      : undefined;
    const chatPath = teamPath(spaceId, 'chat');
    // 照 Ctrl/⌘J：任务详情的「私聊」开着先关它（两个面板不叠）；「对话」页或关了浮动对话时进「对话」页
    function openChat() {
      if (isAskDockOpen()) document.querySelector<HTMLButtonElement>('[data-team-ask-employee]')?.click();
      if (canToggleFloatingChat(pathname, chatPath)) setFloatingChatOpen(true);
      else navigate(chatPath);
    }
    /** 和数字员工私聊这个任务：在「对话」的新对话草稿里先写上任务的编号和标题（没发出的字接在后面），再进对话页。
     *  不走浮动对话：它接着上次的对话，这里没法让它开一段新的。 */
    function askAboutIssue(i: RecentIssue) {
      prefillNewChat(spaceId, `${i.identifier} ${i.title}`);
      navigate(chatPath);
    }
    const typeHint = (type: RecentItem['type']) => <TypeHint>{t(`search.types.${type}`)}</TypeHint>;
    const issueItem = (i: IssueHit | RecentIssue, group: string, disabled = false): Item => ({
      key: `${group}:issue:${i.id}`,
      group,
      label: i.title,
      hint: i.identifier,
      snippets: [
        ...((i as IssueHit).matched_description_snippet ? [{ kind: 'description' as const, text: (i as IssueHit).matched_description_snippet! }] : []),
        ...((i as IssueHit).matched_comment_snippet ? [{ kind: 'comment' as const, text: (i as IssueHit).matched_comment_snippet! }] : []),
      ],
      icon: <StatusIcon category={(i.status_category ?? undefined) as StatusCategory | undefined} />,
      trailing: group === 'recent'
        ? typeHint('issue')
        : <AssigneeFace type={(i as IssueHit).assignee_type} id={(i as IssueHit).assignee_id} />,
      disabled,
      run: go(`issues/${i.id}`),
      openWindow: () =>
        void window.electronAPI.team.openIssueWindow(spaceId, i.id).catch((e) => toast.error(decodeTeamError(e).message)),
    });
    const projectItem = (p: Pick<ProjectHit, 'id' | 'title' | 'icon'> & Partial<ProjectHit>, group: string, disabled = false): Item => ({
      key: `${group}:project:${p.id}`,
      group,
      label: p.title,
      snippets: p.matched_snippet ? [{ kind: 'description' as const, text: p.matched_snippet }] : [],
      icon: (
        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-sm leading-none">
          <ProjectIcon value={p.icon} size={16} />
        </span>
      ),
      trailing: group === 'recent' || !p.status
        ? typeHint('project')
        : <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{tp(`status.${p.status}`, { defaultValue: p.status })}</span>,
      disabled,
      run: go(`projects/${p.id}`),
    });
    const employeeItem = (e: { id: string; name: string; avatar: string }, group: string): Item => ({
      key: `${group}:employee:${e.id}`, group, label: e.name,
      icon: <ActorFace type="employee" id={e.id} name={e.name} />,
      trailing: group === 'recent' ? typeHint('employee') : undefined,
      run: go(`employees/${e.id}`),
    });
    const AutopilotIcon = pages.find((p) => p.page === 'autopilots')?.icon ?? Zap;
    const autopilotItem = (a: { id: string; title: string }, group: string): Item => ({
      key: `${group}:autopilot:${a.id}`, group, label: a.title,
      icon: <AutopilotIcon className={ICON} />,
      trailing: group === 'recent' ? typeHint('autopilot') : undefined,
      run: go(`autopilots/${a.id}`),
    });
    const themeItem = (value: Theme, label: string, Icon: LucideIcon, keywords: string[]) => ({
      key: `theme-${value}`, label, keywords, icon: <Icon className={ICON} />,
      trailing: theme === value ? <Check aria-label={t('search.commands.currentTheme')} className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" /> : undefined,
      run: () => setTheme(value),
    });
    const commands = [
      { key: 'new-issue', label: t('search.commands.newIssue'), keywords: ['new', 'issue', 'create', 'add', '新建', '任务'],
        icon: <SquarePen className={ICON} />, shortcut: newIssueKey, run: () => setCreating('issue') },
      { key: 'chat', label: t('search.commands.chat'), keywords: ['chat', 'talk', 'ask', 'employee', 'agent', '对话', '聊天', '数字员工'],
        icon: <MessageCircle className={ICON} />, shortcut: chatKey, run: openChat },
      // 只在任务页有（和「复制编号」一样认「最近」里的这条任务）
      ...(current
        ? [{ key: 'ask-employee', label: t('search.commands.askEmployee'), keywords: ['ask', 'chat', 'private', 'employee', 'agent', 'issue', '问', '私聊', '数字员工', '任务'],
            icon: <MessageCircle className={ICON} />, run: () => askAboutIssue(current) }]
        : []),
      { key: 'new-project', label: t('search.commands.newProject'), keywords: ['new', 'project', 'create', 'add', '新建', '项目'],
        icon: <Plus className={ICON} />, run: () => setCreating('project') },
      ...(current
        ? [{
            key: 'copy-identifier', label: t('search.commands.copyIdentifier', { identifier: current.identifier }),
            keywords: ['copy', 'id', 'identifier', '复制', current.identifier.toLowerCase()], icon: <Copy className={ICON} />,
            run: () =>
              void navigator.clipboard
                ?.writeText(current.identifier)
                .then(() => toast.success(t('search.copied', { identifier: current.identifier })))
                .catch(() => {}),
          }, {
            // 桌面端没有网页地址（ADR-0024 第 17 条）：「链接」就是任务提及，粘贴进评论、描述会变成任务卡片
            key: 'copy-issue-link', label: t('search.commands.copyLink'),
            keywords: ['copy', 'link', 'share', 'url', 'mention', '复制', '链接', current.identifier.toLowerCase()], icon: <Link2 className={ICON} />,
            // 动态引入：mentions 连着整套 Markdown 渲染，不让命令面板的首屏背上它
            run: () =>
              void import('../issues/mentions')
                .then(({ mentionMarkdown }) => navigator.clipboard.writeText(mentionMarkdown('issue', current.id, current.identifier)))
                .then(() => toast.success(t('search.linkCopied')))
                .catch(() => {}),
          }]
        : []),
      ...(issueId
        ? [
            { key: 'fold-all-comments', label: t('search.commands.foldAllComments'), keywords: ['fold', 'collapse', 'comments', '收起', '折叠', '评论'],
              icon: <ChevronsDownUp className={ICON} />, run: () => foldAllThreads(decodeURIComponent(issueId)) },
            { key: 'unfold-all-comments', label: t('search.commands.unfoldAllComments'), keywords: ['unfold', 'expand', 'comments', '展开', '评论'],
              icon: <ChevronsUpDown className={ICON} />, run: () => unfoldAllThreads(decodeURIComponent(issueId)) },
          ]
        : []),
      themeItem('light', t('search.commands.light'), Sun, ['light', 'theme', 'appearance', 'mode', 'bright', '浅色', '主题']),
      themeItem('dark', t('search.commands.dark'), Moon, ['dark', 'theme', 'appearance', 'mode', 'night', '深色', '主题']),
      themeItem('system', t('search.commands.system'), Monitor, ['system', 'theme', 'appearance', 'mode', 'auto', '系统', '主题']),
    ];
    if (!q && scope === null) {
      // 最近：项目、数字员工、自动化换成列表里最新的名字，列表到了还找不到（删了 / 归档了）就不列
      const recentRows = recent.flatMap((r): Item[] => {
        if (r.type === 'issue') return [issueItem(r, 'recent')];
        if (r.type === 'project') {
          const live = projectList?.find((p) => p.id === r.id);
          return projectList && !live ? [] : [projectItem({ id: r.id, title: live?.title ?? r.title, icon: live?.icon ?? r.icon }, 'recent')];
        }
        if (r.type === 'employee') {
          const live = employeeList?.find((e) => e.id === r.id);
          if (employeeList && (!live || live.archived_at)) return [];
          return [employeeItem({ id: r.id, name: live?.name ?? r.name, avatar: live?.avatar ?? r.avatar }, 'recent')];
        }
        const live = autopilotList?.find((a) => a.id === r.id);
        return autopilotList && !live ? [] : [autopilotItem({ id: r.id, title: live?.title ?? r.title }, 'recent')];
      });
      return [
        ...commands.filter((c) => c.key === 'new-issue' || c.key === 'chat').map((c) => ({ ...c, group: 'new' })),
        ...recentRows.slice(0, RECENT_LIMIT),
      ];
    }
    const pageRows = pages
      .filter((p) => !q || matchesRow(t(`nav.${p.label}`), PAGE_KEYWORDS[p.page] ?? [], q))
      .map((p) => ({ key: `page:${p.page}`, group: 'pages', label: t(`nav.${p.label}`), icon: <p.icon className={ICON} />, run: go(p.page) }));
    const commandRows = commands.filter((c) => !q || matchesRow(c.label, c.keywords, q)).map((c) => ({ ...c, group: 'commands' }));
    if (scope === 'commands') return [...pageRows, ...commandRows];
    if (!q) return [];
    const memberRows = filterMembers(members, q).map((m) => ({
      key: `member:${m.user_id}`, group: 'members', label: m.display_name || m.username,
      icon: <ActorFace type="member" id={m.user_id} name={m.display_name || m.username} />,
      run: go(`members/${encodeURIComponent(m.user_id)}`),
    }));
    const employeeRows = (employeeList ?? [])
      .filter((e) => !e.archived_at && (matchesRow(e.name, [], q) || String(e.number) === q))
      .slice(0, OBJECT_LIMIT)
      .map((e) => employeeItem(e, 'employees'));
    const squadRows = (squadList ?? [])
      .filter((sq) => !sq.archived_at && matchesRow(sq.name, [], q))
      .slice(0, OBJECT_LIMIT)
      .map((sq): Item => ({
        key: `squad:${sq.id}`, group: 'squads', label: sq.name,
        icon: <ActorFace type="squad" id={sq.id} name={sq.name} />,
        run: go(`squads/${sq.id}`),
      }));
    if (scope === 'people') return [...memberRows, ...employeeRows, ...squadRows];
    // 服务端结果还是上一次查询的：有任务目录就先用本地按编号 / 标题秒出的，没有才照画旧结果（不能选）
    const fresh = results.query.toLowerCase() === q;
    const stale = !fresh && !(catalog && projectList);
    const parts = !fresh && catalog && projectList
      ? partitionResults({ issues: searchLocalIssues(catalog, q), projects: searchLocalProjects(projectList, q) }, q)
      : partitionResults(results, results.query);
    const issueRows = [
      ...parts.issues.map((i) => issueItem(i, 'issues', stale)),
      ...parts.cancelledIssues.map((i) => issueItem(i, 'cancelled', stale)),
    ];
    if (scope === 'issues') return issueRows;
    const groupLabel = t('search.groups.views').toLowerCase();
    const listViews = q.length >= 2 && ['views', '视图', groupLabel].some((word) => word.startsWith(q));
    const viewRows: Item[] = [
      ...BUILTIN_VIEWS.map(({ key, page, icon: Icon }): Item => ({
        key: `view:builtin:${key}`, group: 'views', label: t(`search.builtinViews.${key}`),
        icon: <Icon className={ICON} />, run: go(page),
      })),
      ...(savedViews ?? []).map((view): Item => ({
        key: `view:${view.id}`, group: 'views', label: view.name, icon: <Layers className={ICON} />,
        trailing: <TypeHint>{t(view.config.scope === 'my' ? 'nav.myIssues' : 'search.builtinViews.all_issues')}</TypeHint>,
        run: go(`${view.config.scope === 'my' ? 'my-issues' : 'issues'}?view=${encodeURIComponent(view.id)}`),
      })),
    ];
    const rankedViews = viewRows
      .map((item) => ({ item, score: viewScore(item.label, q, listViews) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, OBJECT_LIMIT);
    return [
      ...pageRows,
      ...commandRows,
      ...rankedViews.map(({ item }) => item),
      ...memberRows,
      ...employeeRows,
      ...squadRows,
      ...(autopilotList ?? [])
        .filter((a) => matchesRow(a.title, [], q))
        .slice(0, OBJECT_LIMIT)
        .map((a) => autopilotItem(a, 'autopilots')),
      ...spaces
        .filter((sp) => sp.id !== spaceId && (matchesRow(sp.name, SPACE_KEYWORDS, q) || sp.slug.toLowerCase().includes(q)))
        .map((sp) => ({
          key: `space:${sp.id}`, group: 'spaces', label: sp.name, icon: <Users className={ICON} />,
          trailing: <UnreadBadge count={unread[sp.id] ?? 0} />,
          run: () => navigate(teamPath(sp.id, 'issues')),
        })),
      ...parts.projects.map((p) => projectItem(p, 'projects', stale)),
      ...issueRows.filter((r) => r.group === 'issues'),
      ...parts.cancelledProjects.map((p) => projectItem(p, 'cancelled', stale)),
      ...issueRows.filter((r) => r.group === 'cancelled'),
    ];
  }, [open, scope, text, results, catalog, projectList, employeeList, squadList, autopilotList, savedViews, pages, members, spaces, unread, spaceId, pathname, theme, setTheme, navigate, t, tp, newIssueKey, chatKey]);

  useEffect(() => setActive(0), [open, query, results]);

  const run = (item: Item | undefined, newWindow = false) => {
    if (!item || item.disabled) return;
    close(false);
    (newWindow && item.openWindow ? item.openWindow : item.run)();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const next = movePicker(e, active, items.length);
    if (next !== null) {
      setActive(next);
      // 键盘移动高亮时跟着滚进可视区（鼠标悬停改 active 不滚，免得列表抖）
      document.getElementById(`team-search-${next}`)?.scrollIntoView?.({ block: 'nearest' });
    } else if (pickerStep(e)) {
      e.preventDefault(); // 没有候选时也别让 Ctrl+K 之类漏到全局
      e.stopPropagation();
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation(); // Ctrl+回车别再漏给全局快捷键
      run(items[active], e.ctrlKey || e.metaKey);
    }
  };

  return (
    <>
      <Dialog.Root open={open} onOpenChange={close}>
        <Dialog.Trigger asChild>
          <button type="button" className={NAV_ROW_CLASS}>
            <Search size={15} strokeWidth={1.8} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left">{t('search.trigger')}</span>
            {searchKey && <SessionOrdinalBadgeKbd label={searchKey} />}
          </button>
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
          <Dialog.Content
            aria-describedby={undefined}
            className="modal-panel fixed inset-x-0 top-[15vh] z-[10000] mx-auto flex max-h-[60vh] w-[640px] max-w-[calc(100vw-32px)] flex-col overflow-hidden p-0"
            style={WINDOW_NO_DRAG_STYLE}
          >
            <Dialog.Title className="sr-only">{t('search.trigger')}</Dialog.Title>
            <div className="flex items-center gap-2 border-b border-[var(--border-default)] px-3">
              <Search className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
              <input
                autoFocus
                role="combobox"
                aria-expanded={items.length > 0}
                aria-controls="team-search-results"
                aria-activedescendant={items[active] ? `team-search-${active}` : undefined}
                aria-label={t('search.placeholder')}
                placeholder={t('search.placeholder')}
                className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onKeyDown}
              />
              {serverText !== '' && results.query !== serverText && <Spinner size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
              <Keycaps keys={['Esc']} />
            </div>
            <div id="team-search-results" role="listbox" data-picker-keys="" aria-label={t('search.placeholder')} className="min-h-0 flex-1 overflow-auto px-2 py-1.5">
              {items.map((item, index) => (
                <div key={item.key}>
                  {(index === 0 || items[index - 1].group !== item.group) && (
                    <div className="flex items-center gap-1.5 px-2 pb-1 pt-2 text-xs font-medium text-[var(--text-tertiary)]">
                      {item.group === 'recent' && <Clock className="h-3 w-3" />}
                      {t(`search.groups.${item.group}`)}
                    </div>
                  )}
                  <div
                    id={`team-search-${index}`}
                    role="option"
                    aria-selected={index === active}
                    aria-disabled={item.disabled || undefined}
                    className={cn(
                      'flex min-h-9 cursor-pointer flex-col justify-center gap-0.5 rounded-md px-2 py-1.5 text-sm',
                      index === active && 'bg-[var(--surface-hover)]',
                      item.disabled && 'opacity-50',
                    )}
                    onMouseMove={() => setActive(index)}
                    onClick={(e) => run(item, e.ctrlKey || e.metaKey)}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {item.icon}
                      {item.hint && <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{item.hint}</span>}
                      <span className="min-w-0 flex-1 truncate">
                        <Highlight text={item.label} query={text} />
                      </span>
                      {item.trailing}
                      {item.shortcut && <Keycaps keys={splitKeys(item.shortcut)} />}
                    </div>
                    {item.snippets?.map((sn) => (
                      <div key={sn.kind} className="flex items-start gap-2 pl-[26px] text-xs text-[var(--text-tertiary)]">
                        {sn.kind === 'comment' ? <MessageSquare className="mt-0.5 h-3 w-3 shrink-0" /> : <FileText className="mt-0.5 h-3 w-3 shrink-0" />}
                        <span className="truncate">
                          <Highlight text={sn.text} query={text} />
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {serverText !== '' && results.failed && results.query === serverText && (
                <p className="px-2 py-4 text-center text-sm text-[var(--text-tertiary)]">{t('search.failed')}</p>
              )}
              {text !== '' && !items.length && (serverText === '' || results.query === serverText) && !results.failed && (
                <p className="px-2 py-6 text-center text-sm text-[var(--text-tertiary)]">{t('search.empty')}</p>
              )}
              {text === '' && (scope === 'issues' || scope === 'people') && (
                <p className="px-2 py-6 text-center text-sm text-[var(--text-tertiary)]">
                  {t(scope === 'issues' ? 'search.typeToFindIssue' : 'search.typeToFindPeople')}
                </p>
              )}
            </div>
            {/* 照 Multica PaletteFooter：左边说现在按键干什么，右边教范围前缀 */}
            <div className="flex items-center gap-4 border-t border-[var(--border-default)] px-3 py-2 text-xs text-[var(--text-tertiary)]">
              <div className="flex min-w-0 items-center gap-4 overflow-hidden">
                <Hint keys={['↑', '↓']}>{t('search.footer.navigate')}</Hint>
                <Hint keys={['↵']}>{t('search.footer.select')}</Hint>
                <Hint keys={[getAppShortcutPlatform() === 'darwin' ? '⌘' : 'Ctrl', '↵']}>{t('search.footer.openInWindow')}</Hint>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-4">
                <Hint keys={['>']}>{t('search.footer.commands')}</Hint>
                <Hint keys={['#']}>{t('search.footer.issues')}</Hint>
                <Hint keys={['@']}>{t('search.footer.people')}</Hint>
              </div>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {creating === 'issue' && <NewIssueDialog spaceId={spaceId} onClose={() => setCreating(null)} />}
      {creating === 'project' && <NewProjectDialog spaceId={spaceId} onClose={() => setCreating(null)} />}
    </>
  );
}
