/** 数字员工（第 2 项）的接口形状与小工具。接口见 server/control-plane/awb_cp/team/employees.py。 */
import { teamApi } from '../api';
import type { TeamRun } from '../issues/types';

export type Engine = 'claude' | 'codex';
export type Access = 'private' | 'members' | 'space';

export const ENGINES: Engine[] = ['claude', 'codex'];
export const ENGINE_LABEL: Record<Engine, string> = { claude: 'Claude Code', codex: 'Codex' };
export const MAX_STARTERS = 3;
export const MIN_CONCURRENT = 1;
export const MAX_CONCURRENT = 50;
/** 与服务端 awb_cp/team/employees.py 的 MAX_NAME / MAX_DESCRIPTION 一致；超了前端直接挡住，不静默截断 */
export const NAME_MAX = 128;
export const DESCRIPTION_MAX = 255;

/** 并发上限是 1 到 50 的整数；超范围不夹取，表单提示并挡住保存（NaN 表示输入框是空的或不是整数） */
export const concurrencyValid = (n: number) => Number.isInteger(n) && n >= MIN_CONCURRENT && n <= MAX_CONCURRENT;

/** 名称或描述超过上限（按输入框里的字数算） */
export const identityTooLong = (v: { name: string; description: string }) =>
  v.name.length > NAME_MAX || v.description.length > DESCRIPTION_MAX;

export interface Starter {
  label: string;
  prompt: string;
}

export interface EmployeeSkill {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}

export interface TeamEmployee {
  id: string;
  space_id: string;
  /** 工号：空间内顺序发、改名不变 */
  number: number;
  owner_id: string;
  owner_name: string;
  name: string;
  avatar: string;
  description: string;
  instructions: string;
  starters: Starter[];
  engine: Engine;
  model: string;
  effort: string;
  access: Access;
  access_members: string[];
  memory_enabled: boolean;
  /** 团队运行里能不能用 kwork_ssh / kwork_docs；所有者或空间管理员在设置里改 */
  ssh_enabled: boolean;
  docs_enabled: boolean;
  host_enabled: boolean;
  max_concurrent: number;
  allow_manage_employees?: boolean;
  /** 内置员工的固定标识：'kwork' = 团队空间的内置助手；普通员工为 null */
  system_key: 'kwork' | null;
  custom_env_count: number;
  mcp_config: Record<string, unknown> | null;
  mcp_config_redacted: boolean;
  skills: EmployeeSkill[];
  archived_at: string | null;
  archived_by: string | null;
  /** 已删除的员工只在团队字典里（`include_deleted=true`）出现，选择器等列表里没有 */
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
  can_manage?: boolean;
  can_invoke?: boolean;
  is_owner?: boolean;
  /** 当前查看的人是否团队空间 owner / admin（只有他们能改「允许管理员工」） */
  is_space_admin?: boolean;
  warnings?: string[];
}

export interface SpaceMember {
  user_id: string;
  role: 'owner' | 'admin' | 'member';
  username: string;
  display_name: string;
  avatar?: string;
  kind: 'human' | 'ai';
}

/** 运行（runs.py run_view）：执行记录弹窗直接用它，另带这次的 token 用量；私聊运行带对话 id 和标题。 */
export type EmployeeRun = TeamRun & {
  chat_id?: string | null;
  chat_title?: string;
  /** 运行列表接口随行带回；任务已删或没有任务时是 null */
  issue_identifier?: string | null;
  issue_title?: string | null;
  usage?: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number };
};

export type Workload = 'working' | 'queued' | 'idle';

const RUNNING = new Set(['dispatched', 'running', 'waiting_local_directory']);
const QUEUED = new Set(['queued', 'deferred']);

/** 由活动运行算工作负载：有在跑的 = 处理中，只有排队的 = 排队中，否则空闲。 */
export function workloadOf(runs: { employee_id: string; status: string }[], employeeId: string): { state: Workload; running: number; queued: number } {
  let running = 0;
  let queued = 0;
  for (const run of runs) {
    if (run.employee_id !== employeeId) continue;
    if (RUNNING.has(run.status)) running += 1;
    else if (QUEUED.has(run.status)) queued += 1;
  }
  return { state: running ? 'working' : queued ? 'queued' : 'idle', running, queued };
}

/** 表单里编辑的那部分配置（新建、编辑共用）。 */
export interface EmployeeDraft {
  name: string;
  avatar: string;
  description: string;
  instructions: string;
  starters: Starter[];
  engine: Engine;
  model: string;
  effort: string;
  access: Access;
  access_members: string[];
  memory_enabled: boolean;
  ssh_enabled: boolean;
  docs_enabled: boolean;
  host_enabled: boolean;
  max_concurrent: number;
  /** 只在设置页签里改；新建不带（新员工一律关） */
  allow_manage_employees?: boolean;
  /** 只在新建时带：一起挂上的团队空间 skill */
  skill_ids?: string[];
}

/** 新建默认 Claude Code；模型、思考强度留空，表单拿到引擎目录后自动填成目录第一个模型和它的推荐档 */
export const EMPTY_DRAFT: EmployeeDraft = {
  name: '',
  avatar: '',
  description: '',
  instructions: '',
  starters: [],
  engine: 'claude',
  model: '',
  effort: '',
  access: 'private',
  access_members: [],
  memory_enabled: true,
  ssh_enabled: true,
  docs_enabled: true,
  host_enabled: true,
  max_concurrent: 6,
  skill_ids: [],
};

export function draftOf(employee: TeamEmployee): EmployeeDraft {
  return {
    name: employee.name,
    avatar: employee.avatar,
    description: employee.description,
    instructions: employee.instructions,
    starters: employee.starters ?? [],
    engine: employee.engine,
    model: employee.model,
    effort: employee.effort,
    access: employee.access,
    access_members: employee.access_members ?? [],
    memory_enabled: employee.memory_enabled,
    ssh_enabled: employee.ssh_enabled,
    docs_enabled: employee.docs_enabled,
    host_enabled: employee.host_enabled,
    max_concurrent: employee.max_concurrent,
    allow_manage_employees: employee.allow_manage_employees ?? false,
  };
}

/** 去掉空的开场建议，指定成员以外的档不带名单。 */
export function draftPayload(draft: EmployeeDraft): Record<string, unknown> {
  return {
    ...draft,
    name: draft.name.trim(),
    description: draft.description.trim(),
    starters: draft.starters
      .map((s) => ({ label: s.label.trim(), prompt: s.prompt.trim() }))
      .filter((s) => s.label && s.prompt),
    access_members: draft.access === 'members' ? draft.access_members : [],
  };
}

export interface DraftMessage {
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export interface DraftTurn {
  session_id: string;
  reply: string;
  /** 改了模型时 effort 跟着是那个模型的推荐档 */
  patch: Partial<
    Pick<EmployeeDraft, 'name' | 'description' | 'instructions' | 'starters' | 'skill_ids' | 'model' | 'effort' | 'access' | 'access_members'>
  >;
  messages: DraftMessage[];
}

/** 没建完的起草（只自己看得见） */
export interface DraftSessionSummary {
  id: string;
  engine: Engine;
  name: string;
  last_message: string;
  updated_at: string;
}

export interface DraftSession {
  id: string;
  space_id: string;
  engine: Engine;
  messages: DraftMessage[];
  draft: Partial<EmployeeDraft>;
}

export const employeeApi = {
  list: (spaceId: string, includeArchived = true) =>
    teamApi.get<TeamEmployee[]>(
      `/team/v1/spaces/${spaceId}/employees${includeArchived ? '?include_archived=true' : ''}`,
    ),
  get: (id: string) => teamApi.get<TeamEmployee>(`/team/v1/employees/${id}`),
  /**
   * 启用内置助手 Amadeus：已有就原样返回，没有就以我为所有者建一个。
   * 模型和思考强度一起给（新建团队空间流程），或都不给、由服务端取我目录里该引擎的默认（浮动对话的「启用」条）。
   */
  enableKwork: (
    spaceId: string,
    body: { engine: Engine; language: 'zh' | 'en' } & ({ model: string; effort: string } | { model?: never; effort?: never }),
  ) =>
    teamApi.post<TeamEmployee & { created: boolean }>(`/team/v1/spaces/${spaceId}/employees/kwork`, body),
  create: (spaceId: string, body: Record<string, unknown>) =>
    teamApi.post<TeamEmployee>(`/team/v1/spaces/${spaceId}/employees`, body),
  update: (id: string, body: Record<string, unknown>) => teamApi.patch<TeamEmployee>(`/team/v1/employees/${id}`, body),
  archive: (id: string) => teamApi.post<TeamEmployee>(`/team/v1/employees/${id}/archive`),
  restore: (id: string) => teamApi.post<TeamEmployee>(`/team/v1/employees/${id}/restore`),
  remove: (id: string) => teamApi.del<{ id: string; deleted: boolean }>(`/team/v1/employees/${id}`),
  diskUsage: (id: string) => teamApi.get<{ bytes: number | null }>(`/team/v1/employees/${id}/disk-usage`),
  cancelRuns: (id: string) => teamApi.post<{ cancelled: number }>(`/team/v1/employees/${id}/cancel-tasks`),
  cancelRun: (runId: string) => teamApi.post<EmployeeRun>(`/team/v1/runs/${runId}/cancel`),
  transfer: (id: string, ownerId: string) =>
    teamApi.post<TeamEmployee>(`/team/v1/employees/${id}/transfer`, { owner_id: ownerId }),
  /** AI 多轮起草：一句话开头，之后带 session_id 和当前表单草稿继续；用表单里选的模型跑；patch 只有 AI 这轮改了的项 */
  draft: (
    spaceId: string,
    body: { message: string; engine: Engine; model: string; session_id?: string; draft?: Partial<EmployeeDraft>; turn_id?: string },
  ) => teamApi.post<DraftTurn>(`/team/v1/spaces/${spaceId}/employees/draft`, body),
  /** 点「停止」：让 Server 把这一轮作废（不写进对话）；模型那边照跑完，结果丢掉 */
  cancelDraft: (spaceId: string, turnId: string) =>
    teamApi.post<{ cancelled: boolean }>(`/team/v1/spaces/${spaceId}/employees/draft/cancel`, { turn_id: turnId }),
  draftSessions: (spaceId: string) => teamApi.get<DraftSessionSummary[]>(`/team/v1/spaces/${spaceId}/employees/draft-sessions`),
  getDraftSession: (id: string) => teamApi.get<DraftSession>(`/team/v1/employee-draft-sessions/${id}`),
  saveDraftSession: (id: string, draft: EmployeeDraft) => teamApi.put<{ saved: boolean }>(`/team/v1/employee-draft-sessions/${id}/draft`, { draft }),
  discardDraftSession: (id: string) => teamApi.del<{ deleted: boolean }>(`/team/v1/employee-draft-sessions/${id}`),
  members: (spaceId: string) => teamApi.get<SpaceMember[]>(`/team/v1/spaces/${spaceId}/members`),
  activeRuns: (spaceId: string) => teamApi.get<EmployeeRun[]>(`/team/v1/spaces/${spaceId}/runs?status=active&limit=500`),
  /** 这名员工最近的运行，最新在前；私聊只带当前用户自己的 */
  runs: (spaceId: string, employeeId: string) =>
    teamApi.get<EmployeeRun[]>(`/team/v1/spaces/${spaceId}/runs?employee_id=${employeeId}&limit=100&include_chats=true`),
  getEnv: (id: string) => teamApi.get<{ env: Record<string, string> }>(`/team/v1/employees/${id}/env`),
  putEnv: (id: string, env: Record<string, string>) =>
    teamApi.put<{ env: Record<string, string> }>(`/team/v1/employees/${id}/env`, { env }),
};

/** 数字员工 SSH 主机：把桌面「远程控制 · SSH」组件的 `ssh_host_*` 调用映射到控制面接口。 */
export function employeeSshCall(employeeId: string) {
  const base = `/team/v1/employees/${employeeId}/ssh-hosts`;
  return async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const id = encodeURIComponent(String(params.id ?? ''));
    switch (method) {
      case 'ssh_host_list':
        return teamApi.get(base);
      case 'ssh_host_add':
        return teamApi.post(base, params);
      case 'ssh_host_update':
        return teamApi.put(`${base}/${id}`, params);
      case 'ssh_host_remove':
        return teamApi.del(`${base}/${id}`);
      case 'ssh_host_test':
        return teamApi.post(`${base}/test`, params);
      case 'ssh_host_secret':
        // 已存的密钥不回给桌面；编辑时留空即沿用原来的
        return {};
      default:
        throw new Error(`unsupported ${method}`);
    }
  };
}
