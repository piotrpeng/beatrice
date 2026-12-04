/**
 * 工作流与状态库的数据形状和纯函数（照 Multica issueworkflow / templates.ts），与控制面 workflows.py 对齐。
 */

export type StatusCategory = 'unstarted' | 'started' | 'done' | 'closed';
export const CATEGORIES: StatusCategory[] = ['unstarted', 'started', 'done', 'closed'];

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

export type HandlerType = 'none' | 'employee' | 'member' | 'squad' | 'project_lead';

export interface StepHandler {
  type: HandlerType;
  id?: string;
}

export interface WorkflowStep {
  status_key: string;
  handler: StepHandler;
  instructions: string;
  next_status_key?: string;
  back_status_key?: string;
}

export interface Workflow {
  id: string;
  space_id: string;
  name: string;
  description: string;
  is_default: boolean;
  /** 建它的成员；Default 没有 owner（null） */
  owner_id?: string | null;
  steps: WorkflowStep[];
  project_ids: string[];
  created_at: string;
  updated_at: string;
}

/** 能改 / 删 / 改交接这个工作流：空间 owner / admin 都行；命名工作流的 owner 也行（照服务端 _load_editable）。 */
export function canEditWorkflow(
  workflow: Pick<Workflow, 'is_default' | 'owner_id'>,
  role: string | null | undefined,
  myId: string | null | undefined,
): boolean {
  if (role === 'owner' || role === 'admin') return true;
  return !workflow.is_default && !!myId && workflow.owner_id === myId;
}

export interface MappingPlan {
  required: { status_key: string; issue_count: number; suggested_status_key: string }[];
  unchanged: { status_key: string; issue_count: number }[];
  total_issues: number;
  affected_issues: number;
}

export interface TeamProjectLite {
  id: string;
  title: string;
  lead_type: string | null;
  lead_id: string | null;
  workflow_id: string | null;
}

export const FIXED_HEAD = ['backlog', 'todo'];
export const FIXED_TAIL = ['blocked', 'done', 'cancelled'];
/** 进入时从不交接（搁置、完成、取消） */
export const NEVER_HANDS_OFF = ['backlog', 'done', 'cancelled'];

export function isFixed(key: string): boolean {
  return FIXED_HEAD.includes(key) || FIXED_TAIL.includes(key);
}

export function handsOff(step: Pick<WorkflowStep, 'handler'> | undefined | null): boolean {
  return !!step && step.handler.type !== 'none';
}

export function missingHandlerId(handler: StepHandler): boolean {
  return !handler.id && handler.type !== 'none' && handler.type !== 'project_lead';
}

/** 步骤自己的「完成后进入」，否则看板上下一个不是 blocked 的列。 */
export function nextStatus(steps: Pick<WorkflowStep, 'status_key' | 'next_status_key'>[], key: string): string {
  const i = steps.findIndex((s) => s.status_key === key);
  if (i < 0) return '';
  if (steps[i]!.next_status_key) return steps[i]!.next_status_key!;
  return steps.slice(i + 1).find((s) => s.status_key !== 'blocked')?.status_key ?? '';
}

/** 项目用的工作流：选了且还在就用它，否则 Default。 */
export function projectWorkflow(workflows: Workflow[], project: Pick<TeamProjectLite, 'workflow_id'> | null) {
  return workflows.find((w) => w.id === project?.workflow_id) ?? workflows.find((w) => w.is_default) ?? null;
}

/** 步骤的处理人落到具体负责人；项目负责人没设时为 null。 */
export function stepHandlerActor(
  step: WorkflowStep | undefined,
  project: Pick<TeamProjectLite, 'lead_type' | 'lead_id'> | null,
): { type: string; id: string } | null {
  if (!step) return null;
  const { type, id } = step.handler;
  if ((type === 'employee' || type === 'member' || type === 'squad') && id) return { type, id };
  if (type === 'project_lead' && project?.lead_type && project.lead_id) {
    return { type: project.lead_type, id: project.lead_id };
  }
  return null;
}

export type TemplateId = 'delivery' | 'content' | 'community';

/** 新建工作流的模板：只列中间列；`name` 保存时新建（或复用同名状态），名字是 i18n key。 */
export const WORKFLOW_TEMPLATES: {
  id: TemplateId;
  columns: ({ status: string } | { name: string; category: 'unstarted' | 'started' })[];
}[] = [
  { id: 'delivery', columns: [{ status: 'in_progress' }, { status: 'in_review' }, { name: 'qa', category: 'started' }] },
  {
    id: 'content',
    columns: [
      { name: 'drafting', category: 'started' },
      { name: 'editing', category: 'started' },
      { name: 'scheduled', category: 'started' },
    ],
  },
  {
    id: 'community',
    columns: [
      { name: 'triage', category: 'unstarted' },
      { name: 'replying', category: 'started' },
      { name: 'waiting', category: 'started' },
    ],
  },
];
