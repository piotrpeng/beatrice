/**
 * 「工位」页签（ADR-0028）：员工的所有者和空间 owner/admin 以员工身份浏览、修改它的工作目录，开终端。
 *
 * 左栏按「项目 / SSH 主机 / 任务与目标 / 其他」分组：SSH 项目和主机看的是远程机器，任务的临时目录标出
 * 什么时候会被清理。右边是 Solo 的文件树（放左边）和正文，终端在底部。
 *
 * 文件树和终端直接用 Solo 的组件，只是 remoteHostId 换成 `awb-employee:<id>`：main 据此连员工归属的
 * 节点、带那张工位票（票只留在 main，见 `main/awb/nodeScope.ts`）。进了哪个目录、在哪开了终端报给
 * 控制面记进改动记录。
 */

import { toggleAtScrollAnchor } from '../components/scrollAnchorToggle';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  ListTodo,
  RefreshCw,
  Server,
  SquareTerminal,
  Target,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_ROW_HINT_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import {
  buildSshProjectWorkingDir,
  type EmployeeSshHost,
  type EmployeeWorkspaceEntry,
  type EmployeeWorkspaceOpenResult,
} from '../../../../shared/awbProfile';
import type { FileBrowserState } from '../../right-sidebar/plugins/file-browser';
import { FileBrowserBody } from '../../right-sidebar/plugins/file-browser/FileBrowserBody';
import type { TabKindHostContext } from '../../right-sidebar/types';
import { disposeTerminalResources } from '../../workspace-terminal/disposeTerminal';
import { LazyTerminalTabBody as TerminalTabBody } from '../../workspace-terminal/LazyTerminalTabBody';
import { DEFAULT_TERMINAL_STATE, type TerminalState } from '../../workspace-terminal/terminalState';
import { decodeTeamError, teamApi } from '../api';
import { LoadFailed } from '../components/LoadStates';
import type { TeamEmployee } from './types';
import { LIST_ROW_BASE, LIST_ROW_META, LIST_ROW_TITLE, LIST_ROW_TWO_LINE, listRowState } from '../components/listRow';

type Side = 'remote' | 'scratch';
type GroupId = 'project' | 'host' | 'task' | 'other';
type T = (key: string, opts?: Record<string, unknown>) => string;

/** 左栏选中的一项：一个工作目录，或一台 SSH 主机（`host:<id>`） */
type Selection = string;
const hostKey = (id: string): Selection => `host:${id}`;

/** 一处具体位置，改动记录按它记 */
type Location = { workspace: string } | { ssh: { host: string; dir: string } };

const KIND_ICON = { issue: ListTodo, goal: Target, project: FolderGit2, other: Folder } as const;

function groupOf(entry: EmployeeWorkspaceEntry): GroupId {
  if (entry.kind === 'project') return 'project';
  return entry.kind === 'other' ? 'other' : 'task';
}

export function EmployeeWorkspaceTab({ employee, runId }: { employee: TeamEmployee; runId: string | null }) {
  const { t } = useTranslation('teamEmployees');
  const [opened, setOpened] = useState<EmployeeWorkspaceOpenResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [side, setSide] = useState<Side>('remote');
  const [browser, setBrowser] = useState<FileBrowserState>({ selectedFilePath: null });
  const [collapsed, setCollapsed] = useState<ReadonlySet<GroupId>>(new Set());
  /** SSH 主机的家目录（文件树要绝对根），选中时才去解析 */
  const [homes, setHomes] = useState<Record<string, { path?: string; error?: string }>>({});

  const load = useCallback(
    (focusRun: string | null) => {
      setError(null);
      window.electronAPI.team
        .openEmployeeWorkspace(employee.id, focusRun)
        .then((res) => {
          setOpened(res);
          const focus = res.focus;
          const valid = (key: Selection | null) =>
            key !== null &&
            (res.workspaces.some((w) => w.name === key) || res.sshHosts.some((h) => hostKey(h.id) === key));
          setSelected((current) => focus?.workspace ?? (valid(current) ? current : null) ?? defaultSelection(res));
          setSide('remote');
          // SSH 项目默认看远程目录，运行落在 Server 侧临时目录里的子路径对它没意义
          const reveal = focus?.path && !res.workspaces.find((w) => w.name === focus.workspace)?.ssh ? focus.path : null;
          setBrowser(reveal ? { selectedFilePath: null, revealDirPath: reveal, revealDirNonce: Date.now() } : { selectedFilePath: null });
        })
        .catch((err: unknown) => setError(decodeTeamError(err).message));
    },
    [employee.id],
  );
  useEffect(() => load(runId), [load, runId]);

  const host = opened?.sshHosts.find((h) => hostKey(h.id) === selected) ?? null;
  const entry = host ? null : (opened?.workspaces.find((w) => w.name === selected) ?? null);

  useEffect(() => {
    if (!host || homes[host.id]) return;
    window.electronAPI.team
      .employeeSshHome(employee.id, host.id)
      .then((path) => setHomes((prev) => ({ ...prev, [host.id]: { path } })))
      .catch((err: unknown) => setHomes((prev) => ({ ...prev, [host.id]: { error: decodeTeamError(err).message } })));
  }, [employee.id, host, homes]);

  const target = useMemo<{ workdir: string; location: Location } | null>(() => {
    if (host) {
      const home = homes[host.id]?.path;
      return home ? { workdir: buildSshProjectWorkingDir(host.id, home), location: { ssh: { host: host.id, dir: home } } } : null;
    }
    if (!entry) return null;
    if (entry.ssh && (side === 'remote' || !entry.scratch)) {
      return { workdir: buildSshProjectWorkingDir(entry.ssh.host, entry.ssh.dir), location: { ssh: entry.ssh } };
    }
    return { workdir: `awb://${entry.name}`, location: { workspace: entry.name } };
  }, [host, homes, entry, side]);

  if (error) {
    return <LoadFailed title={t('workspace.loadFailed')} message={error} onRetry={() => load(runId)} />;
  }
  if (!opened) return <p className={SETTINGS_ROW_HINT_CLASS}>{t('workspace.loading')}</p>;

  const select = (key: Selection) => {
    setSelected(key);
    setSide('remote');
    setBrowser({ selectedFilePath: null });
  };
  const groups: Array<{ id: GroupId; rows: Array<{ key: Selection; node: ReactNode }> }> = [
    { id: 'project', rows: [] },
    { id: 'host', rows: [] },
    { id: 'task', rows: [] },
    { id: 'other', rows: [] },
  ];
  const byId = Object.fromEntries(groups.map((g) => [g.id, g.rows])) as Record<GroupId, (typeof groups)[number]['rows']>;
  for (const w of opened.workspaces) {
    byId[groupOf(w)].push({
      key: w.name,
      node: <WorkspaceRow entry={w} active={w.name === selected} onSelect={() => select(w.name)} />,
    });
  }
  for (const h of opened.sshHosts) {
    byId.host.push({
      key: hostKey(h.id),
      node: <HostRow host={h} active={hostKey(h.id) === selected} onSelect={() => select(hostKey(h.id))} />,
    });
  }
  const hostState = host ? homes[host.id] : undefined;

  return (
    <div className="flex w-full flex-col gap-3" data-testid="employee-workspace">
      {opened.workspaces.length === 0 && opened.sshHosts.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--border-default)] px-4 py-8 text-center text-13 text-[var(--text-secondary)]">
          {t('workspace.empty')}
        </p>
      ) : (
        <div className="flex h-[calc(100vh-252px)] min-h-[480px] overflow-hidden rounded-xl border border-[var(--border-default)]">
          <div className="flex w-64 shrink-0 flex-col border-r border-[var(--border-default)]">
            <div className="flex shrink-0 items-center justify-between px-3 py-2 text-11 font-medium text-[var(--text-tertiary)]">
              {t('workspace.listLabel')}
              <button
                type="button"
                aria-label={t('workspace.refresh')}
                title={t('workspace.refresh')}
                onClick={() => load(null)}
                className="rounded-md p-1 hover:text-[var(--text-secondary)]"
              >
                <RefreshCw size={13} aria-hidden />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto py-1" role="listbox" aria-label={t('workspace.listLabel')}>
              {groups
                .filter((g) => g.rows.length > 0)
                .map((g) => {
                  const folded = collapsed.has(g.id);
                  return (
                    <section key={g.id} data-workspace-group={g.id}>
                      <button
                        type="button"
                        aria-expanded={!folded}
                        onClick={(event) => toggleAtScrollAnchor(event.currentTarget, () =>
                          setCollapsed((prev) => {
                            const next = new Set(prev);
                            if (folded) next.delete(g.id);
                            else next.add(g.id);
                            return next;
                          }),
                        )}
                        className="flex w-full items-center gap-1 px-3 pb-1 pt-2.5 text-11 font-medium text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]"
                      >
                        {folded ? <ChevronRight size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
                        {t(`workspace.groups.${g.id}`)}
                        <span className="ml-auto tabular-nums">{g.rows.length}</span>
                      </button>
                      {!folded && (
                        <ul>
                          {g.rows.map((r) => (
                            <li key={r.key}>{r.node}</li>
                          ))}
                        </ul>
                      )}
                    </section>
                  );
                })}
            </div>
          </div>
          {target ? (
            <WorkspaceBody
              key={`${opened.remoteHostId}|${target.workdir}`}
              employeeId={employee.id}
              entry={entry}
              target={target}
              remoteHostId={opened.remoteHostId}
              side={side}
              onSide={(next) => {
                setSide(next);
                setBrowser({ selectedFilePath: null });
              }}
              browser={browser}
              onBrowser={setBrowser}
            />
          ) : (
            host && (
              <p className="m-auto px-6 text-center text-13 text-[var(--text-secondary)]">
                {hostState?.error
                  ? t('workspace.hostFailed', { host: host.id, message: hostState.error })
                  : t('workspace.hostLoading', { host: host.id })}
              </p>
            )
          )}
        </div>
      )}
    </div>
  );
}

/** 先看它正在干的，其次按左栏从上往下第一个 */
function defaultSelection(res: EmployeeWorkspaceOpenResult): Selection | null {
  const running = res.workspaces.find((w) => w.running);
  if (running) return running.name;
  for (const group of ['project', 'host', 'task', 'other'] as const) {
    if (group === 'host') {
      if (res.sshHosts[0]) return hostKey(res.sshHosts[0].id);
      continue;
    }
    const hit = res.workspaces.find((w) => groupOf(w) === group);
    if (hit) return hit.name;
  }
  return null;
}

function workspaceTitle(entry: EmployeeWorkspaceEntry, t: T): string {
  if (entry.kind === 'issue') return [entry.identifier, entry.title].filter(Boolean).join(' ');
  if (entry.kind === 'goal') return t('workspace.goalTitle', { title: entry.title });
  if (entry.kind === 'project') return entry.title;
  return entry.name;
}

function relativeTime(iso: string, language: string): string {
  const seconds = (Date.parse(iso) - Date.now()) / 1000;
  const format = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  const abs = Math.abs(seconds);
  if (abs < 3600) return format.format(Math.round(seconds / 60), 'minute');
  if (abs < 2 * 86400) return format.format(Math.round(seconds / 3600), 'hour');
  return format.format(Math.round(seconds / 86400), 'day');
}

/** 第二行：项目写位置，任务写状态（多久前跑过 / 什么时候被清理），其他写目录名 */
function entryDetail(entry: EmployeeWorkspaceEntry, t: T, language: string): { text: string; warn?: boolean } {
  if (entry.kind === 'project') {
    return { text: entry.ssh ? `${entry.ssh.host}:${entry.ssh.dir || '~'}` : t('workspace.serverProject') };
  }
  if (entry.kind === 'other') return { text: entry.name };
  if (entry.cleanup_at && !entry.running) {
    const soon = Date.parse(entry.cleanup_at) <= Date.now();
    const when = soon ? t('workspace.cleanupSoon') : t('workspace.cleanupAt', { when: relativeTime(entry.cleanup_at, language) });
    return { text: `${t("workspace.closed")} · ${when}`, warn: true };
  }
  if (entry.last_run_at && !entry.running) {
    return { text: t('workspace.idle', { when: relativeTime(entry.last_run_at, language) }) };
  }
  return { text: entry.name };
}

function RowButton({
  active,
  icon: Icon,
  title,
  detail,
  warn,
  running,
  data,
  onSelect,
}: {
  active: boolean;
  icon: typeof Folder;
  title: string;
  detail: string;
  warn?: boolean;
  running?: boolean;
  data: Record<string, string>;
  onSelect: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      {...data}
      onClick={onSelect}
      className={cn('cursor-pointer text-left', LIST_ROW_BASE, LIST_ROW_TWO_LINE, listRowState(active))}
    >
      <Icon size={14} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn(LIST_ROW_TITLE, 'truncate text-[var(--text-primary)]')} title={title}>
          {title}
        </span>
        <span className={cn(LIST_ROW_META, 'truncate', warn ? 'text-[var(--warning-fg)]' : 'text-[var(--text-tertiary)]')} title={detail}>
          {detail}
        </span>
      </span>
      {running && (
        <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 text-[var(--diff-add-fg)]">
          {t('workspace.running')}
        </span>
      )}
    </button>
  );
}

function WorkspaceRow({ entry, active, onSelect }: { entry: EmployeeWorkspaceEntry; active: boolean; onSelect: () => void }) {
  const { t, i18n } = useTranslation('teamEmployees');
  const detail = entryDetail(entry, t, i18n.language);
  return (
    <RowButton
      active={active}
      icon={entry.ssh ? Server : KIND_ICON[entry.kind]}
      title={workspaceTitle(entry, t)}
      detail={detail.text}
      warn={detail.warn}
      running={entry.running}
      data={{ 'data-workspace': entry.name }}
      onSelect={onSelect}
    />
  );
}

function HostRow({ host, active, onSelect }: { host: EmployeeSshHost; active: boolean; onSelect: () => void }) {
  return (
    <RowButton
      active={active}
      icon={Server}
      title={host.id}
      detail={[host.user, host.host].filter(Boolean).join('@')}
      data={{ 'data-ssh-host': host.id }}
      onSelect={onSelect}
    />
  );
}

function recordEvent(employeeId: string, action: 'dir' | 'terminal', location: Location): void {
  // 记不上不挡人用：签票那条「打开了工位」由控制面自己记，这里只是补上具体进了哪
  teamApi.post(`/team/v1/employees/${employeeId}/workspace-events`, { action, ...location }).catch((err: unknown) => {
    console.warn('[employee-workspace] record event failed', err);
  });
}

function WorkspaceBody({
  employeeId,
  entry,
  target,
  remoteHostId,
  side,
  onSide,
  browser,
  onBrowser,
}: {
  employeeId: string;
  /** 选的是 SSH 主机时为 null */
  entry: EmployeeWorkspaceEntry | null;
  target: { workdir: string; location: Location };
  remoteHostId: string;
  side: Side;
  onSide: (side: Side) => void;
  browser: FileBrowserState;
  onBrowser: Dispatch<SetStateAction<FileBrowserState>>;
}) {
  const { t } = useTranslation('teamEmployees');
  const [terminalOpen, setTerminalOpen] = useState(false);
  const { workdir, location } = target;
  const ctx = useMemo<TabKindHostContext>(
    () => ({
      tabId: `employee-workspace:${remoteHostId}:${workdir}`,
      sessionId: '',
      workdir,
      remoteHostId,
      deviceLinkDeviceId: null,
      patchState: (patch) => onBrowser((prev) => ({ ...prev, ...(patch as Partial<FileBrowserState>) })),
      onVisibilityChange: () => undefined,
      setCloseInterceptor: () => () => undefined,
    }),
    [workdir, remoteHostId, onBrowser],
  );
  // 按目录挂载（父组件 key 带 workdir），挂上即「进了这个目录」
  const [entered] = useState(() => location);
  useEffect(() => recordEvent(employeeId, 'dir', entered), [employeeId, entered]);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {/* 左栏已经标明选的是哪个任务 / 对话 / 主机，这里不再重复标题和路径，只在 SSH 项目上放「远程 / 临时」切换 */}
      {entry?.ssh && entry.scratch && (
        <div className="flex justify-end border-b border-[var(--border-default)] px-3 py-1.5">
          <SegmentedControl<Side>
            value={side}
            onValueChange={onSide}
            aria-label={t('workspace.sideLabel')}
            height={26}
            optionHeight={22}
            options={[
              { value: 'remote', label: t('workspace.remote') },
              { value: 'scratch', label: t('workspace.scratch') },
            ]}
          />
        </div>
      )}
      {entry?.running && (
        <p className="border-b border-[var(--border-default)] px-3 py-1.5 text-12 text-[var(--warning-fg)]">{t('workspace.runningWarning')}</p>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <FileBrowserBody state={browser} ctx={ctx} active treeSide="left" />
      </div>
      <div className="border-t border-[var(--border-default)]">
        <div className="flex items-center justify-between px-3 py-1">
          <span className="inline-flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            <SquareTerminal size={13} aria-hidden />
            {t('workspace.terminal')}
          </span>
          <Button variant="secondary" tone="quiet" size="sm" compact onClick={() => setTerminalOpen((v) => !v)} data-testid="employee-workspace-terminal-toggle">
            {terminalOpen ? <X size={13} /> : <SquareTerminal size={13} />}
            {terminalOpen ? t('workspace.closeTerminal') : t('workspace.openTerminal')}
          </Button>
        </div>
        {terminalOpen && (
          <WorkspaceTerminal
            workdir={workdir}
            remoteHostId={remoteHostId}
            onOpen={() => recordEvent(employeeId, 'terminal', location)}
          />
        )}
      </div>
    </div>
  );
}

/** 一条终端，跟着这个页签走：关掉 / 切目录 / 离开页签就把远端 shell 一起关了。 */
function WorkspaceTerminal({ workdir, remoteHostId, onOpen }: { workdir: string; remoteHostId: string; onOpen: () => void }) {
  const [tabId] = useState(() => `employee-term-${crypto.randomUUID()}`);
  const [state, setState] = useState<TerminalState>(DEFAULT_TERMINAL_STATE);
  const [opened] = useState(() => onOpen);
  useEffect(() => {
    opened();
    return () => disposeTerminalResources(tabId);
  }, [tabId, opened]);
  const ctx = useMemo<TabKindHostContext>(
    () => ({
      tabId,
      sessionId: '',
      workdir,
      remoteHostId,
      deviceLinkDeviceId: null,
      patchState: (patch) => setState((prev) => ({ ...prev, ...(patch as Partial<TerminalState>) })),
      onVisibilityChange: () => undefined,
      setCloseInterceptor: () => () => undefined,
    }),
    [tabId, workdir, remoteHostId],
  );
  return (
    <div className="flex h-64 flex-col" data-testid="employee-workspace-terminal">
      <TerminalTabBody state={state} ctx={ctx} active />
    </div>
  );
}
