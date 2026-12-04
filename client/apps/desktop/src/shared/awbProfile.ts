/** Shared, credential-free AWB session types. Credentials remain in desktop main. */

export function isAwbDataOwnerId(ownerId: string): boolean {
  return /^awb-[a-f0-9]{64}$/.test(ownerId);
}

export const AWB_REMOTE_HOST_ID = 'awb';
export const AWB_DEFAULT_WORKDIR = 'awb://default';

export function isAwbRemoteHostId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.trim() === AWB_REMOTE_HOST_ID;
}

/**
 * 管理者打开数字员工工位（ADR-0028）时文件浏览和终端用的传输标识：走员工归属节点和那张
 * 工位票。main 在 IPC 入口把它换回 `'awb'`（见 `main/awb/nodeScope.ts`），会话里不会出现。
 */
export const EMPLOYEE_REMOTE_HOST_PREFIX = 'awb-employee:';

export function employeeRemoteHostId(employeeId: string): string {
  return `${EMPLOYEE_REMOTE_HOST_PREFIX}${employeeId}`;
}

/** 打开员工工位时控制面回的一条工作目录（`kind=project` 时 `title` 是项目名，SSH 项目带 `ssh`）。 */
export interface EmployeeWorkspaceEntry {
  name: string;
  kind: 'issue' | 'goal' | 'project' | 'other';
  title: string;
  identifier: string | null;
  running: boolean;
  last_run_at: string | null;
  /** 节点预计回收这个目录的时间（任务 / 目标关闭后 24 小时）；不会被回收的为 null */
  cleanup_at: string | null;
  ssh: { host: string; dir: string } | null;
  /** Server 上有没有它的目录；没跑过任务的 SSH 项目只有远程目录 */
  scratch: boolean;
}

/** 员工 `~/.ssh` 里登记的主机，工位里从远程账号的家目录开始浏览 */
export interface EmployeeSshHost {
  id: string;
  user: string;
  host: string;
}

export interface EmployeeWorkspaceOpenResult {
  remoteHostId: string;
  workspaces: EmployeeWorkspaceEntry[];
  sshHosts: EmployeeSshHost[];
  /** 从某次运行打开时，那次运行所在的工作区和子目录 */
  focus: { workspace: string; path: string } | null;
}

export function parseEmployeeRemoteHostId(id: string | null | undefined): string | null {
  if (typeof id !== 'string' || !id.startsWith(EMPLOYEE_REMOTE_HOST_PREFIX)) return null;
  return id.slice(EMPLOYEE_REMOTE_HOST_PREFIX.length) || null;
}

export const SSH_WORKDIR_SCHEME = 'ssh://';

/** `ssh://web-1/srv/app` → `{ host: 'web-1', dir: '/srv/app' }`; otherwise null. */
export function parseSshProjectWorkingDir(
  workingDir: string | null | undefined,
): { host: string; dir: string } | null {
  if (!workingDir?.startsWith(SSH_WORKDIR_SCHEME)) return null;
  const rest = workingDir.slice(SSH_WORKDIR_SCHEME.length);
  const slash = rest.indexOf('/');
  const host = (slash < 0 ? rest : rest.slice(0, slash)).trim();
  if (!host || isAwbRemoteHostId(host)) return null;
  return { host, dir: slash < 0 ? '/' : rest.slice(slash).replace(/\/+$/, '') || '/' };
}

export function buildSshProjectWorkingDir(host: string, dir: string): string {
  const abs = dir.startsWith('/') ? dir.replace(/\/+$/, '') : `/${dir}`;
  return `${SSH_WORKDIR_SCHEME}${host}${abs || '/'}`;
}

/**
 * 按当前 workingDir 推导远端会话身份 —— workingDir 决定身份,不是反过来。
 * `awb://` 前缀恒为 AWB;`ssh://host/dir` 恒为该 host,两种 scheme 都不认旧值,
 * 防止编辑任务换了工作区/主机后,已存的 remoteHostId 还留着旧身份。只有
 * workingDir 不带 scheme(旧版裸路径 SSH 行,scheme 前建的存量数据)时才没有
 * 别的信息来源,才落回 fallback(调用方已存的 remoteHostId)。
 *
 * 定时任务表单(scheduleFormLogic.buildScheduleInput)与 runner 触发时
 * (scheduler-host/runner.ts)共用同一份口径,避免两处各写一次同类判断。
 */
export function deriveRemoteHostIdForWorkingDir(
  workingDir: string | null | undefined,
  fallback: string | null | undefined,
): string | undefined {
  const dir = (workingDir ?? '').trim();
  if (dir.startsWith('awb://')) return AWB_REMOTE_HOST_ID;
  if (dir.startsWith(SSH_WORKDIR_SCHEME)) return parseSshProjectWorkingDir(dir)?.host ?? undefined;
  return fallback?.trim() || undefined;
}

export function sshProjectBasename(dir: string): string {
  const cleaned = dir.trim().replace(/\/+$/, '') || '/';
  if (cleaned === '/') return '/';
  const idx = cleaned.lastIndexOf('/');
  return idx < 0 ? cleaned : cleaned.slice(idx + 1) || '/';
}

/** Older rows stored the full path as the name; treat those as unnamed. */
export function sshProjectDisplayName(name: string | null | undefined, dir: string): string {
  const trimmed = (name ?? '').trim();
  const cleaned = dir.trim().replace(/\/+$/, '') || '/';
  if (!trimmed || trimmed === dir.trim() || trimmed === cleaned) return sshProjectBasename(dir);
  return trimmed;
}

/**
 * Canonical SSH-project cwd: `ssh://<hostId>/<abs>`.
 *
 * AWB workspaces (`remoteHostId=awb` / `awb://…`) and device-link sessions are
 * not SSH projects. Bare `/home/dev` plus a host id is the leftover spelling
 * from older session rows — rebuild the scheme so the file tree, terminal, and
 * create-in-project draft all hit the node helper.
 */
export function reconstructSshProjectWorkingDir(
  workingDir: string | null | undefined,
  remoteHostId: string | null | undefined,
  deviceLinkDeviceId?: string | null,
): string | null {
  if (deviceLinkDeviceId) return null;
  const parsed = parseSshProjectWorkingDir(workingDir);
  if (parsed) return buildSshProjectWorkingDir(parsed.host, parsed.dir);
  if (isAwbRemoteHostId(remoteHostId)) return null;
  const host = typeof remoteHostId === 'string' ? remoteHostId.trim() : '';
  if (!host) return null;
  const dir = (workingDir ?? '').trim().replace(/\\/g, '/');
  if (!dir || dir.startsWith('awb://') || dir.startsWith(SSH_WORKDIR_SCHEME)) return null;
  if (!dir.startsWith('/')) return null;
  return buildSshProjectWorkingDir(host, dir.replace(/\/+$/, '') || '/');
}

/**
 * 会话是否跑在 Kwork Server 上(cc-mgr 托管,消耗 Server 侧共享额度池)。
 * 与具体引擎无关——Claude Code / Codex / Pi 走这条路径判据相同。
 *
 * 与 maker-ipc/register.ts 的 `isAwbRemoteHostId(host) || sshCwd` 同口径:
 * `ssh://host/dir` 项目由 Server 建 scratch 工作区托管,消耗的是同一份额度;
 * device-link 与本机原生 SSH(裸路径且无 host)不算。
 */
export function isAwbBackedSession(
  workingDir: string | null | undefined,
  remoteHostId: string | null | undefined,
  deviceLinkDeviceId?: string | null,
): boolean {
  if (deviceLinkDeviceId) return false;
  if (isAwbRemoteHostId(remoteHostId)) return true;
  // `awb://<ws>` 只可能是 Server 上的工作区,判据不该依赖调用方记得带
  // remoteHostId —— 两种前缀必须同等成立(`ssh://` 由下面那行覆盖)。
  // 实测过漏判的代价:改动集在 dispatch 时按"远程会话"被整个清掉,codex 的
  // turn_diff 落不了库,界面上一张改动卡片都没有,而且不报错。
  if ((workingDir ?? '').trim().startsWith('awb://')) return true;
  return reconstructSshProjectWorkingDir(workingDir, remoteHostId) !== null;
}

/** Scratch AWB workspace for an `ssh://host/dir` project (the agent process still needs a real cwd). */
export function sshScratchWorkspaceName(cwd: string): string {
  const slug = cwd
    .slice(SSH_WORKDIR_SCHEME.length)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `ssh-${slug || 'host'}`;
}

/**
 * 工作目录是否落在 Kwork Server 上。
 *
 * 两种拼写都算:`awb://<ws>` 是 AWB 工作区,`ssh://host/dir` 是 SSH 项目 —— 后者的
 * Claude 也跑在 Server 上(scratch 工作区),只是用 kwork_ssh 去操作那台远程机器。
 * 只判 `awb://` 前缀会把 SSH 项目当成本机路径,拿去做本地 FS / git 操作必然落空。
 *
 * 与 `isAwbBackedSession` 的区别:那个按 (workingDir, remoteHostId) 判会话,这个只看
 * 一个工作目录字符串 —— 调度任务、skill 扫描这些地方手上只有 workdir。
 */
export function isAwbBackedWorkdir(workdir: string | null | undefined): boolean {
  const raw = (workdir ?? '').trim();
  return raw.startsWith('awb://') || raw.startsWith(SSH_WORKDIR_SCHEME);
}

/**
 * 换算成 Server 上的工作区 workdir(`awb://<ws>[/rel]`);不在 Server 上则 null。
 *
 * `ssh://host/dir` → 该项目的 scratch 工作区 `awb://ssh-<slug>`(与 awb-cc.ts 的
 * `resolveAwbWorkspacePath` 同名)。直接把 `ssh://` 路径丢给 parseAwbWorkdir 会取
 * 路径最后一段当工作区名,两台机器上的同名目录会撞成同一个工作区。
 */
export function awbServerWorkdir(workdir: string | null | undefined): string | null {
  const raw = (workdir ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('awb://')) return raw;
  const ssh = parseSshProjectWorkingDir(raw);
  if (!ssh) return null;
  return `awb://${sshScratchWorkspaceName(buildSshProjectWorkingDir(ssh.host, ssh.dir))}`;
}

/**
 * 附件落地用的 AWB 工作区 workdir(没有则 null)。
 *
 * `ssh://host/dir` 项目的 agent 并不跑在远端主机上,而是跑在 Server 为它建的
 * scratch 工作区里(awb-cc.ts `resolveAwbWorkspacePath`)。附件跟着 cwd 走:上传到
 * 那个工作区的 `uploads/`,远端 agent(Claude Code / Codex / Pi)用工作区相对路径
 * Read 就能打开。
 */
export function awbAttachmentWorkdir(
  workingDir: string | null | undefined,
  remoteHostId: string | null | undefined,
  deviceLinkDeviceId?: string | null,
): string | null {
  if (deviceLinkDeviceId) return null;
  const sshCwd = reconstructSshProjectWorkingDir(workingDir, remoteHostId, deviceLinkDeviceId);
  if (sshCwd) return `awb://${sshScratchWorkspaceName(sshCwd)}`;
  if (!isAwbRemoteHostId(remoteHostId)) return null;
  return (workingDir ?? '').trim() || null;
}

export function claudeResumeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  if (!s || s === '<pending>' || s === 'pending' || s === 'new') return undefined;
  if (
    s.startsWith('awb:') ||
    s.startsWith('resume_') ||
    s.startsWith('usage:') ||
    s.startsWith('sess_')
  ) {
    return undefined;
  }
  return s;
}

export { isAwbDefaultWorkdir, isDialogueWorkdir } from '@cindy/maker-shared/dialogue-workdir';

export function parseAwbWorkdir(workdir: string | null | undefined): string {
  const raw = (workdir ?? '').trim();
  if (!raw) return 'default';
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    return rest.split(/[/\\]/)[0] || 'default';
  }
  if (!raw.includes('/') && !raw.includes('\\')) return raw;
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || 'default';
}

export function parseAwbWorkdirParts(workdir: string | null | undefined): {
  workspace: string;
  rel: string;
} {
  const raw = (workdir ?? '').trim();
  if (!raw.startsWith('awb://')) return { workspace: parseAwbWorkdir(raw), rel: '' };
  const rest = raw.slice('awb://'.length).replace(/^\/+/, '').replace(/\/+$/, '');
  const segments = rest.split(/[/\\]/).filter(Boolean);
  if (segments.length === 0) return { workspace: 'default', rel: '' };
  return { workspace: segments[0], rel: segments.slice(1).join('/') };
}

/**
 * 归一成 Server 上的 `awb://<ws>[/rel]`。
 *
 * `ssh://host/dir` 项目的 Claude 跑在 Server 为它建的 scratch 工作区里,原样按路径
 * 解析会取最后一段当工作区名,读到别的工作区(或 404)。
 */
export function resolveAwbBackedWorkdir(workDir: string | null | undefined): string {
  const raw = typeof workDir === 'string' && workDir.trim() ? workDir.trim() : 'default';
  if (raw.startsWith('awb://')) return raw;
  const sshScratch = awbAttachmentWorkdir(raw, null);
  if (sshScratch) return sshScratch;
  return `awb://${parseAwbWorkdir(raw)}`;
}

export interface AwbPublicSnapshot {
  configured: boolean;
  user: string | null;
  operator: string | null;
  displayName: string | null;
  nodeId: string | null;
  controlPlaneUrl: string;
  nodeExpiresAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  /** 最近一次请求按错误码判定连不上 Server（主进程 `awb/reachability.ts`），离线横幅只看它。 */
  offline: boolean;
  /** 上次登录态是被 Server 作废的（不是用户自己登出）：登录页据此说明原因。 */
  signedOutReason?: AwbSignedOutReason | null;
}

/**
 * Server 作废登录态的原因（控制面换票回 401 的码归类）。取值与
 * `logic.confirm.sessionExpiredReason.*` 文案 key 对齐，弹窗和登录页共用一套文案。
 */
export type AwbSignedOutReason = 'account-unavailable' | 'session-revoked' | 'expired';
