/**
 * 项目与项目资源：类型、常量、共用数据钩子（接口见 server/control-plane/awb_cp/team/projects.py）。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useRef } from 'react';

import { teamApi } from '../api';
import type { IssueCatalog } from '../issues/catalog';
import type { TeamRun } from '../issues/types';
import { useFailedRuns, useWorkingRuns } from '../issues/useIssues';
import { teamQueryClient } from '../query/client';
import { refreshPins, usePinList } from '../query/pins';
import {
  employeeListOptions,
  memberListOptions,
  projectMapOptions,
  spaceDetailOptions,
  squadListOptions,
  workspaceKeys,
} from '../query/queries';

const NO_PROJECT_OF: Map<string, string> = new Map();

export const PROJECT_STATUSES = ['planned', 'in_progress', 'paused', 'completed', 'cancelled'] as const;
export const PROJECT_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export type ProjectPriority = (typeof PROJECT_PRIORITIES)[number];

export type ProjectVisibility = 'workspace' | 'private';

export interface TeamProject {
  id: string;
  space_id: string;
  title: string;
  description: string;
  icon: string;
  status: ProjectStatus;
  priority: ProjectPriority;
  lead_type: 'member' | 'employee' | null;
  lead_id: string | null;
  workflow_id?: string | null;
  visibility?: ProjectVisibility;
  last_activity_at?: string;
  archived_at?: string | null;
  start_date: string | null;
  due_date: string | null;
  created_at: string;
  issue_count: number;
  done_count: number;
  cancelled_count: number;
  resource_count: number;
}

/** 已有任务保留归档项目关系，选择新项目只用字典中的活动列表。 */
export function catalogProject(
  catalog: Pick<IssueCatalog, 'projects' | 'archivedProjects'>,
  id: string | null | undefined,
) {
  return id ? catalog.projects.find((project) => project.id === id) ?? catalog.archivedProjects?.get(id) : undefined;
}

export type ResourceRef =
  /** 共享文件夹：Kwork 存一份，所有数字员工共用（blob_id 只在添加时：本机文件夹打的 zip 作初始内容） */
  | { source: 'shared'; converted_from?: string; blob_id?: string }
  | { source: 'git'; git_url: string; ref?: string; default_branch_hint?: string }
  /** 只在添加时：让控制面在空间连的 GitLab 上新建仓库（可带上传的文件夹作第一次提交），存下来就是 git */
  | { source: 'new'; name?: string; blob_id?: string }
  /**
   * SSH 机器（ADR-0045）：项目里的数字员工跑任务时都能连，凭证存在服务端、不回（has_secret 表示存了）。
   * host_id 由服务端按 user@host[:port] 生成；老资源只有 host_id（+ dir），员工各自登记同 id 的主机去连
   */
  | { host_id?: string; host_label?: string; host?: string; port?: number; user?: string; auth?: SshAuth; dir?: string }
  /** SVN 仓库：每名员工用自己的 SSH 账号在这台主机上 checkout 一份（ADR-0039） */
  | { host_id: string; host_label?: string; url: string };

export type SshAuth = 'password' | 'key';

export interface ResourceInput {
  kind: 'awb' | 'svn' | 'ssh';
  ref: ResourceRef;
  label?: string;
  /** 从当前账号的 Solo 主机复制时，仅提交源主机标识。 */
  source_host_id?: string;
  /** 只在添加 / 修改 SSH 机器时：密码或私钥（改的时候不填 = 沿用已存的） */
  secret?: string;
}

export interface TeamProjectResource extends ResourceInput {
  id: string;
  project_id: string;
  position: number;
  /** SSH 机器存了登录凭证 */
  has_secret?: boolean;
}

export function isShared(res: ResourceInput): boolean {
  return res.kind === 'awb' && 'source' in res.ref && res.ref.source === 'shared';
}

export function isGit(res: ResourceInput): boolean {
  return res.kind === 'awb' && 'source' in res.ref && res.ref.source === 'git';
}

/**
 * 执行模式，与服务端 resource_execution 一致：Git（含新建的仓库）= 并行（每个任务一个 worktree）；
 * 共享文件夹 = 共享（员工同时干活，结束时同步）；SVN = 每名员工一份（员工之间并行）；SSH = 一台机器（不当工作目录，员工都能连）。
 */
export function resourceMode(res: ResourceInput): 'worktree' | 'shared' | 'per_employee' | 'machine' {
  if (res.kind === 'svn') return 'per_employee';
  if (res.kind !== 'awb' || !('source' in res.ref)) return 'machine';
  return res.ref.source === 'shared' ? 'shared' : 'worktree';
}

/** 项目文件的下载地址（主进程只放行这几种，见 main/team/ipc.ts projectFileUrl）。 */
export function projectFileUrl(resourceId: string, kind: 'shared' | 'git' | 'ssh', path: string, versionId?: string): string {
  const query = versionId ? `version_id=${encodeURIComponent(versionId)}` : `path=${encodeURIComponent(path)}`;
  return `/team/v1/project-resources/${resourceId}/${kind === 'shared' ? 'files' : kind}/content?${query}`;
}

/** SVN 资源的地址（不是 SVN 资源返回 null） */
export const svnRef = (res: ResourceInput) => (res.kind === 'svn' && 'url' in res.ref ? res.ref : null);

export interface Actor {
  /** 小队只用来显示任务负责人的名字，不能当项目负责人 */
  type: 'member' | 'employee' | 'squad';
  id: string;
  name: string;
}

/** `member:<id>` / `employee:<id>` ↔ lead 字段。 */
export function leadKey(type: string | null, id: string | null): string {
  return type && id ? `${type}:${id}` : '';
}

export function parseLeadKey(key: string): { lead_type: string | null; lead_id: string | null } {
  const at = key.indexOf(':');
  return at > 0 ? { lead_type: key.slice(0, at), lead_id: key.slice(at + 1) } : { lead_type: null, lead_id: null };
}

/**
 * SSH 机器（凭证存在项目上、项目里的数字员工都能连）谁能加 / 改 / 移除：空间 owner / admin，或真人项目负责人。
 * 数字员工当负责人不算。和服务端 `_require_machine_role` 同口径；服务端仍会 403，这里只是别让普通成员看见了又保存不了。
 */
export function canManageSshMachine(role: string | undefined, lead: { lead_type: string | null; lead_id: string | null }, myId: string | null): boolean {
  if (role === 'owner' || role === 'admin') return true;
  return lead.lead_type === 'member' && !!myId && lead.lead_id === myId;
}

/** 团队空间成员 + 数字员工（负责人候选、名字显示）+ 小队（名字显示）+ 我的角色。 */
export function useSpaceActors(spaceId: string): { actors: Actor[]; role: string; refresh: () => void } {
  const members = useQuery(memberListOptions(spaceId), teamQueryClient).data;
  const employees = useQuery(employeeListOptions(spaceId), teamQueryClient).data;
  const squads = useQuery(squadListOptions(spaceId), teamQueryClient).data;
  const detail = useQuery(spaceDetailOptions(spaceId), teamQueryClient).data;
  const actors = useMemo<Actor[]>(
    () => [
      ...(members ?? []).filter((m) => m.kind !== 'ai').map((m) => ({ type: 'member' as const, id: m.user_id, name: m.display_name })),
      ...(employees ?? []).filter((e) => !e.archived_at).map((e) => ({ type: 'employee' as const, id: e.id, name: e.name })),
      ...(squads ?? []).map((s) => ({ type: 'squad' as const, id: s.id, name: s.name })),
    ],
    [members, employees, squads],
  );
  const refresh = useCallback(() => {
    if (!spaceId) return;
    for (const queryKey of [workspaceKeys.members(spaceId), workspaceKeys.employees(spaceId), workspaceKeys.squads(spaceId), workspaceKeys.detail(spaceId)]) {
      void teamQueryClient.invalidateQueries({ queryKey });
    }
  }, [spaceId]);
  return { actors, role: detail?.role ?? '', refresh };
}

export function actorName(actors: Actor[], type: string | null, id: string | null): string {
  if (!type || !id) return '';
  return actors.find((a) => a.type === type && a.id === id)?.name ?? '';
}

export const canDeleteProject = (role: string) => role === 'owner' || role === 'admin';

/** 置顶 / 取消置顶（个人偏好，接口在第 1 项 spaces）。 */
export function usePinnedProjects(spaceId: string): { pinned: Map<string, string>; toggle: (projectId: string) => Promise<void> } {
  const pins = usePinList(spaceId).data;
  const pinned = useMemo(
    () => new Map((pins ?? []).filter((p) => p.item_type === 'project').map((p) => [p.item_id, p.id])),
    [pins],
  );
  /** 在途的项目：连点时后一次按旧的 pinned 判断，会重复置顶或重复取消（后者 404） */
  const inflight = useRef(new Set<string>());
  const toggle = useCallback(
    async (projectId: string) => {
      if (inflight.current.has(projectId)) return;
      inflight.current.add(projectId);
      try {
        const pinId = pinned.get(projectId);
        if (pinId) await teamApi.del(`/team/v1/pins/${pinId}`);
        else await teamApi.post(`/team/v1/spaces/${spaceId}/pins`, { item_type: 'project', item_id: projectId });
        await refreshPins(spaceId);
      } finally {
        inflight.current.delete(projectId);
      }
    },
    [pinned, spaceId],
  );
  return { pinned, toggle };
}

type Translate = (key: string, opts?: Record<string, unknown>) => string;

/** 运行报错（多是 git / ssh 的 stderr）挑一句人看得懂的：常见几种翻成白话，其余取最后一行 fatal / error。 */
export function runErrorDetail(error: string | null | undefined, t: Translate): string {
  if (!error) return '';
  const host = /could not resolve host(?:name)?[:\s]+([^\s'":]+)/i.exec(error);
  if (host) return t('failure.resolveHost', { host: host[1] });
  if (/authentication failed|permission denied|could not read username|returned error: 403/i.test(error)) return t('failure.auth');
  if (/repository not found|does not appear to be a git repository|returned error: 404/i.test(error)) return t('failure.notFound');
  if (/timed out/i.test(error)) return t('failure.timeout');
  const lines = error.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = [...lines].reverse().find((l) => /^(fatal|error):/i.test(l)) ?? lines[lines.length - 1] ?? '';
  return line.replace(/^(fatal|error):\s*/i, '').slice(0, 200);
}

const gitRef = (res: ResourceInput) => ('source' in res.ref && res.ref.source === 'git' ? res.ref : null);

/** Git 地址里的主机（https://host/… 或 git@host:…）。 */
export function gitHost(url: string): string {
  return (/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)/i.exec(url) ?? /^(?:[^@/]+@)?([^:/]+):/.exec(url))?.[1] ?? '';
}

/**
 * Git 地址的格式问题（和服务端 projects.valid_git_url 同口径）：'' = 没填或合法；'invalid' = 不是 http(s) / ssh / git URL
 * 也不是 `user@host:path`；'token' = 地址里带了密码 / 令牌（服务端会拒）。
 */
export function gitUrlProblem(raw: string): '' | 'invalid' | 'token' {
  const url = raw.trim();
  if (!url) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]/i.test(url)) {
    try {
      const u = new URL(url);
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(u.protocol) || !u.hostname) return 'invalid';
      return u.password ? 'token' : '';
    } catch {
      return 'invalid';
    }
  }
  if (/\s/.test(url) || url.includes('://') || url.startsWith('-')) return 'invalid';
  const colon = url.indexOf(':');
  const at = url.indexOf('@');
  return colon > 0 && colon < url.length - 1 && at < colon && colon > at + 1 ? '' : 'invalid';
}

/**
 * 把贴进来的浏览器地址栏链接拆成仓库地址 + ref（照 Multica splitGithubUrlRef，不止 GitHub）：
 * `https://host/组/仓库/tree/release/2026-09`、GitLab 的 `https://host/组/仓库/-/tree/release/2026-09` →
 * 地址 `https://host/组/仓库`、ref `release/2026-09`。只认 `/tree/`（`/blob/`、PR 链接不是检出基线，原样留给格式校验）；
 * ref 里多段按分支名整段留（`feat/x`）；带 `?` / `#` 的部分丢掉；没匹配时原样返回（含输入中的空格，不吃用户正在敲的字符）。
 */
export function splitGitUrlRef(input: string): { url: string; ref?: string } {
  const url = input.trim();
  const m = url.match(/^(https?:\/\/[^/\s?#]+\/[^/\s?#]+(?:\/[^/\s?#]+)+)\/-\/tree\/([^\s?#]+)(?:[?#]\S*)?$/i)
    ?? url.match(/^(https?:\/\/[^/\s?#]+\/[^/\s?#]+(?:\/[^/\s?#]+)+?)(?:\/-)?\/tree\/([^\s?#]+)(?:[?#]\S*)?$/i);
  if (!m) return { url: input };
  try {
    const ref = decodeURIComponent(m[2].replace(/\/+$/, ''));
    const invalidChar = Array.from(ref).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
    const invalidComponent = ref.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'));
    if (ref && ref !== '@' && !ref.endsWith('.') && !invalidComponent && !invalidChar
      && !/[\s~^:?*\[\\]/.test(ref) && !ref.includes('..') && !ref.includes('@{')) {
      return { url: m[1].replace(/\.git$/i, ''), ref };
    }
  } catch {
    // Keep an invalid escape in the original input for the URL validator.
  }
  return { url: input };
}

/** 没填名称时的卡片标题：Git 取仓库名，SVN 取地址最后一级（trunk 取它上一级），SSH 取机器 id（user@host），共享文件夹没有（用类型名）。 */
export function resourceTitle(res: ResourceInput): string {
  if (res.label) return res.label;
  const git = gitRef(res);
  if (git) return git.git_url.replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).pop() ?? '';
  const svn = svnRef(res);
  if (svn) {
    const parts = svn.url.replace(/\/+$/, '').split('/');
    return (parts[parts.length - 1] === 'trunk' && parts.length > 4 ? parts[parts.length - 2] : parts[parts.length - 1]) ?? '';
  }
  if (res.kind === 'ssh') {
    const ref = res.ref as { host_id?: string; host_label?: string };
    return res.source_host_id || ref.host_label || ref.host_id || '';
  }
  if ('source' in res.ref && res.ref.source === 'new') return res.ref.name ?? '';
  return '';
}

/**
 * 这个资源最近一次「准备工作环境」失败的运行（服务端不按资源记拉取结果，这里近似）：
 * 只看项目里各任务最近一次失败、原因是 environment_prepare_failed 的运行，报错原文里出现这个资源的
 * Git 地址（去掉结尾 .git）、或「Could not resolve host: <这个资源的主机>」、或 SVN 地址，就算它（SSH 机器不当工作目录，不算）。
 */
export function resourceFailure(res: ResourceInput, runs: TeamRun[]): TeamRun | undefined {
  const git = gitRef(res);
  const matches = (error: string) => {
    if (git) {
      const host = gitHost(git.git_url);
      const resolve = /could not resolve host(?:name)?[:\s]+([^\s'":]+)/i.exec(error)?.[1];
      return error.includes(git.git_url.replace(/\.git$/, '')) || (!!host && resolve === host);
    }
    const svn = svnRef(res);
    // SSH 机器不当工作目录，准备工位时不碰它
    return !!svn && !!svn.url && error.includes(svn.url);
  };
  return runs
    .filter((r) => r.failure_reason === 'environment_prepare_failed' && r.error && matches(r.error))
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0];
}

export interface ProjectRunSignal {
  /** 最近一次运行失败的任务数（和任务页「运行失败」同口径） */
  failed: number;
  /** 正在这个项目的任务上干活的数字员工（去重） */
  working: string[];
}

/**
 * 项目列表每一行的运行信号：哪些项目有任务运行失败、有数字员工在干活。服务端不按项目汇总，
 * 这里用空间的运行（useFailedRuns / useWorkingRuns）加上任务所属项目拼出来。
 */
export function useProjectRunSignals(spaceId: string): Map<string, ProjectRunSignal> {
  const failedRuns = useFailedRuns(spaceId);
  const working = useWorkingRuns(spaceId);
  const projectOf = useQuery(projectMapOptions(spaceId), teamQueryClient).data ?? NO_PROJECT_OF;
  return useMemo(() => {
    const out = new Map<string, ProjectRunSignal>();
    const at = (issueId: string) => {
      const project = projectOf.get(issueId);
      if (!project) return null;
      if (!out.has(project)) out.set(project, { failed: 0, working: [] });
      return out.get(project)!;
    };
    for (const id of failedRuns.keys()) {
      const s = at(id);
      if (s) s.failed += 1;
    }
    for (const [id, who] of working.byIssue) {
      const s = at(id);
      if (s) for (const w of who) if (!s.working.includes(w.name)) s.working.push(w.name);
    }
    return out;
  }, [projectOf, failedRuns, working]);
}
