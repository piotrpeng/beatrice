/** 任务、评论、运行的接口形状（与控制面 awb_cp/team/issues.py、comments.py、runs.py 一致）。 */
import type { IssueUnblock } from './unblock';
import type { GoalStatus } from '../goals/model';
import type { PlatformDetails } from '../platformText';
import type { PullRequestState } from '../vcs/types';

export type ActorType = 'member' | 'employee' | 'squad' | 'system';
export type IssuePriority = 'urgent' | 'high' | 'medium' | 'low' | 'none';
export type StatusCategory = 'unstarted' | 'started' | 'done' | 'closed';

export interface TeamLabel {
  id: string;
  space_id: string;
  name: string;
  color: string;
  description: string;
}

export interface TeamStatus {
  id: string;
  key: string;
  name: string;
  description: string;
  category: StatusCategory;
  color: string;
  icon: string;
  is_system: boolean;
  position: number;
  archived_at: string | null;
}

export type PropertyType =
  | 'text'
  | 'number'
  | 'select'
  | 'multi_select'
  | 'date'
  | 'checkbox'
  | 'url'
  | 'actor'
  | 'multi_actor'
  | 'multi_text'
  | 'multi_url';

export interface PropertyOption {
  id: string;
  name: string;
  color: string;
}

export interface TeamProperty {
  id: string;
  space_id: string;
  name: string;
  type: PropertyType;
  description: string;
  config: { options?: PropertyOption[] };
  position: number;
  archived_at: string | null;
}

export interface TeamAttachment {
  id: string;
  blob_id: string;
  issue_id: string | null;
  comment_id: string | null;
  filename: string;
  content_type: string;
  size_bytes: number;
  image_width?: number | null;
  image_height?: number | null;
  uploader_type: string;
  uploader_id: string;
  /** 从正文粘贴 / 拖入嵌进去的：不进下面的附件列表（正文里的图删了也不冒出来） */
  embedded?: boolean;
  created_at: string;
}

export interface TimelineAttachment extends TeamAttachment {
  comment_created_at: string | null;
  /** 有预览引用时只随同一评论的第一条附件返回。 */
  comment_content: string | null;
}

export interface TeamReaction {
  id: string;
  target_type: 'comment' | 'issue';
  target_id: string;
  actor_type: string;
  actor_id: string;
  emoji: string;
  created_at: string;
}

export interface TeamIssue {
  id: string;
  space_id: string;
  number: number;
  identifier: string;
  title: string;
  description: string;
  status: string;
  status_category: StatusCategory | null;
  status_name: string;
  priority: IssuePriority;
  assignee_type: ActorType | null;
  assignee_id: string | null;
  creator_type: ActorType;
  creator_id: string;
  requester_id?: string | null;
  merge_requests?: { id: string; number: number; state: PullRequestState; title: string; html_url: string; repo: string }[];
  merge_request_count?: number;
  merge_requests_span_repos?: boolean;
  parent_id: string | null;
  stage: number | null;
  project_id: string | null;
  /** 所属目标（第 32 项） */
  goal?: { id: string; title: string; status: GoalStatus } | null;
  position: number;
  start_date: string | null;
  due_date: string | null;
  properties: Record<string, unknown>;
  labels: TeamLabel[];
  revision: number;
  /** 标为重复时的原任务（只在 cancelled 时有值） */
  duplicate_of_issue_id?: string | null;
  duplicate_of?: { id: string; identifier: string; title: string; status: string } | null;
  /** 受阻时等谁、等什么（离开受阻即清空） */
  unblock?: IssueUnblock | null;
  /** 归档时间：只有已结束的任务能归档，默认列表和搜索里不出现；重新打开时清空 */
  archived_at?: string | null;
  last_activity_at: string;
  created_at: string;
  updated_at: string;
  attachments?: TeamAttachment[];
  reactions?: TeamReaction[];
  /** 列表接口才带：子任务进度（done = 到达完成 / 关闭类状态的个数） */
  child_progress?: { total: number; done: number };
  /** 详情接口才带：从评论创建的子任务挂着的来源快照（awb_cp/team/source_context.py） */
  source_context?: IssueSourceContext;
}

/** 来源快照里的附件：直接引用 blob，附件摘掉、任务删掉后仍能打开 */
export interface SourceContextAttachment {
  id: string;
  blob_id: string;
  owner_type: 'issue' | 'comment';
  owner_id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  created_at: string;
  /** 从正文嵌入的（只有嵌入的才带）：来源上下文里在正文原位显示，不单列成卡片 */
  embedded?: boolean;
}

export interface SourceContextIssueSnapshot {
  id: string;
  identifier: string;
  number: number;
  title: string;
  description: string | null;
  created_at: string;
  attachments: SourceContextAttachment[];
}

export interface SourceContextCommentSnapshot {
  id: string;
  parent_id: string | null;
  type: string;
  content: string;
  author: { type: ActorType; id: string; name: string };
  created_at: string;
  attachments: SourceContextAttachment[];
  /** 有回复时删掉的评论（墓碑） */
  deleted?: boolean;
}

/** GET /comments/{id}/sub-issue-preview */
export interface SourceContextPreview {
  source_issue: SourceContextIssueSnapshot;
  comment_thread: SourceContextCommentSnapshot[];
  anchor_comment_id: string;
  capture_token: string;
}

export interface IssueSourceContext {
  id: string;
  captured_at: string;
  display_state: 'unchanged' | 'changed' | 'unavailable' | 'deleted';
  source_issue_state: 'unchanged' | 'changed' | 'unavailable' | 'deleted';
  comment_thread_state: 'unchanged' | 'changed' | 'unavailable';
  anchor_comment_state: 'available' | 'deleted';
  can_open_current_source: boolean;
  change_reasons: ('issue_title' | 'issue_description' | 'issue_description_attachments' | 'comment_thread')[];
  change_details: {
    changed_comment_ids: string[];
    added_comments: SourceContextCommentSnapshot[];
    removed_comment_ids: string[];
    description_attachment_changes: { kind: 'added' | 'removed'; attachment_id: string; filename: string }[];
  };
  snapshot: { source_issue: SourceContextIssueSnapshot; comment_thread: SourceContextCommentSnapshot[]; anchor_comment_id: string };
  current_source: { issue_id: string; anchor_comment_id: string; identifier: string } | null;
  source_author_state: {
    type: string;
    id: string;
    captured_name: string;
    current_name?: string;
    state: 'unchanged' | 'renamed' | 'archived' | 'deleted_agent' | 'no_longer_in_workspace' | 'unavailable';
  }[];
}

export interface TriggerOutcome {
  target_type: string;
  target_id: string;
  status: 'queued' | 'coalesced' | 'deferred' | 'steered' | 'blocked';
  reason_code: string;
}

/** 创建或更新的调用方回执，详情与实时同步仍使用 TeamIssue。 */
export type IssueWriteResult = TeamIssue & { trigger_outcomes?: TriggerOutcome[] };

export interface TeamComment {
  id: string;
  issue_id: string;
  space_id: string;
  author_type: ActorType;
  author_id: string;
  content: string;
  type: 'comment' | 'progress_update' | 'status_change' | 'system';
  parent_id: string | null;
  thread_root_id: string;
  resolved_at: string | null;
  resolved_by_type: string | null;
  resolved_by_id: string | null;
  conclusion_comment_id: string | null;
  source_run_id: string | null;
  /** 由快捷操作发出时是那条快捷操作的 id */
  quick_action_id?: string | null;
  /** 平台写的句子（卡住纠偏、委派回传）的文案 key + 参数；content 是英文原文 */
  details?: PlatformDetails | null;
  revision: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  reactions: TeamReaction[];
  attachments: TeamAttachment[];
  trigger_outcomes?: TriggerOutcome[];
}

export interface ActivityEntry {
  type: 'activity';
  id: string;
  issue_id: string;
  actor_type: ActorType;
  actor_id: string;
  action: string;
  details: Record<string, unknown>;
  created_at: string;
}

export type TimelineEntry = ActivityEntry | (TeamComment & { comment_type: TeamComment['type']; type: 'comment' });

export interface TeamMember {
  user_id: string;
  kind?: 'human' | 'ai';
  role: 'owner' | 'admin' | 'member' | 'guest';
  username: string;
  display_name: string;
  /** 本人在「个人资料」里设的头像 data URL；空 = 显示首字母 */
  avatar: string;
}

export interface TeamEmployeeLite {
  skills?: import('../employees/types').EmployeeSkill[];
  id: string;
  name: string;
  avatar: string;
  description?: string;
  owner_id: string;
  archived_at: string | null;
  can_invoke?: boolean;
  /** 所有者 / 空间 owner/admin：运行记录上给「打开工位」 */
  can_manage?: boolean;
}

export interface TeamSquadLite {
  id: string;
  name: string;
  /** 表情 / 文字 / 上传的图 */
  avatar: string;
  leader_id?: string;
  archived_at?: string | null;
}

export interface TeamProjectLite {
  id: string;
  title: string;
  icon: string;
}

export type RunStatus =
  | 'deferred'
  | 'queued'
  | 'dispatched'
  | 'waiting_local_directory'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TeamRunContextReceipt {
  brief_bytes: number;
  input_bytes: number;
  inline_skill_bytes: number;
  resumed: boolean;
  model?: string;
  mcp_servers?: string[];
  sources?: {
    kind: 'team_rules' | 'employee_instructions' | 'space_context' | 'project_context' | 'runtime_context' | 'run_input' | 'instruction_file';
    size_bytes: number;
    delivery: 'inline' | 'available';
    name?: string;
  }[];
  packages: {
    id: string;
    name: string;
    version: number;
    size_bytes: number;
    delivery: 'inline' | 'linked' | 'mounted';
  }[];
}

export interface TeamRun {
  id: string;
  usage_squad_id?: string | null;
  restricted?: boolean;
  space_id: string;
  employee_id: string;
  employee_name: string;
  kind: string;
  issue_id: string | null;
  source_issue?: { id: string; title: string; identifier: string };
  status: RunStatus;
  trigger_source: string;
  trigger_comment_id: string | null;
  coalesced_comment_ids?: string[];
  trigger_summary: string | null;
  trigger_actor?: { id: string; type: string };
  attempt: number;
  failure_reason: string | null;
  /** 排队原因：node_busy 是节点内存不足；employee_busy 是负责人没有空闲并发名额 */
  wait_reason?: string | null;
  error: string | null;
  cancelled_by_type: string | null;
  cancelled_by_id: string | null;
  cancelled_by_name: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  /** 派发时间（排队的运行没有；执行日志的计时从 started_at ?? dispatched_at ?? created_at 起） */
  dispatched_at?: string | null;
  engine?: string;
  model?: string;
  /** 本次运行的用量；还在跑的运行费用是 0，结束后才有 */
  usage?: TeamRunUsage;
  supplements?: TeamSupplement[];
  result_output?: string | null;
  /** 任务运行完成但没发出评论时，供活动时间线展示的最终输出。 */
  timeline_output?: string | null;
  /** 领取时挂载的 Skill 各用了第几版 {skill_id: version}（第 29 项） */
  skill_versions?: Record<string, number>;
  context_receipt?: TeamRunContextReceipt | null;
  /** Git 项目上的任务分支 */
  branch_name?: string | null;
  /** 运行结束推任务分支的结果；null = 没推（不是 Git 项目或没有新提交） */
  /** `reason: 'auth'`：远端认证不过（没配 / 令牌被拒 / 没有推送权限） */
  push?: { ok: true; sha: string } | { ok: false; error: string; reason?: 'auth' } | null;
  /** SVN 项目这次运行：提交了哪些版本、工作副本里还剩哪些没提交；收集失败只有 error；不是 SVN 项目为 null */
  svn?: TeamRunSvn | null;
  /** 运行结束共享文件夹的同步结果；null = 这次运行不在共享文件夹上 */
  sync?: {
    ok: boolean;
    applied: number;
    merged: number;
    copies: { path: string; copy: string }[];
    skipped: { path: string; reason: string }[];
    error?: string;
  } | null;
}

export interface TeamRunUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: number;
  cost_breakdown: {
    input_usd: number;
    output_usd: number;
    cache_read_usd: number;
    cache_write_usd: number;
    cache_savings_usd: number;
  } | null;
}

export interface TeamSupplement {
  id: string;
  run_id: string;
  comment_id: string;
  status: 'pending' | 'delivering' | 'delivered' | 'failed';
  failure_reason: string | null;
  delivered_at: string | null;
}

export interface TeamRunMessage {
  run_id: string;
  seq: number;
  type: string;
  tool: string | null;
  call_id: string | null;
  content: string | null;
  input: unknown;
  output: string | null;
  created_at?: string;
  /** 工具输出超过服务端上限，只存了开头一段预览 */
  output_truncated?: boolean;
}

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  'deferred',
  'queued',
  'dispatched',
  'waiting_local_directory',
  'running',
];

export function isActiveRun(run: TeamRun): boolean {
  return ACTIVE_RUN_STATUSES.includes(run.status);
}

/**
 * 最近一次运行失败、且没有在跑的运行时返回它：之后成功过或正在跑就不算失败。
 * 详情页标题下红条、执行日志默认展开历史，任务页卡片 / 行的「运行失败」都看它。
 */
export function latestFailedRun(runs: TeamRun[]): TeamRun | null {
  if (runs.some(isActiveRun)) return null;
  // 没有时间的（老数据 / 测试桩）保持接口给的顺序（新的在前）
  const latest = [...runs].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0];
  return latest?.status === 'failed' ? latest : null;
}

/** 任务的子任务和按阶段的完成数（`GET /issues/{id}/children`） */
export interface ChildrenResult {
  issues: TeamIssue[];
  groups: { stage: number | null; issue_ids: string[]; total: number; closed: number }[];
}

export interface SvnRevision {
  revision: number;
  author: string;
  date: string;
  message: string;
}

export type TeamRunSvn =
  | { url: string; path: string; revisions: SvnRevision[]; uncommitted: string[]; error?: undefined }
  | { url: string; error: string };
