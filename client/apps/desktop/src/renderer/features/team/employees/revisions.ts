/** 数字员工配置改动记录（第 26 项）的接口形状与纯逻辑。接口见 server/control-plane/awb_cp/team/revisions.py。 */
import { diffLines } from 'diff';

import { teamApi } from '../api';

export interface RevisionRun {
  id: string;
  kind: string;
  issue_id: string | null;
  chat_id: string | null;
  issue_identifier: string | null;
  issue_title: string | null;
}

export interface EmployeeRevision {
  id: string;
  space_id: string;
  employee_id: string;
  actor_type: 'member' | 'employee' | 'system';
  actor_id: string;
  actor_name: string;
  run_id: string | null;
  run: RevisionRun | null;
  /** update：改配置；env_read：读到了环境变量的值；workspace_*：工位里进了目录 / 开了终端（ADR-0028） */
  action: 'update' | 'env_read' | 'workspace_open' | 'workspace_dir' | 'workspace_terminal';
  field: string;
  old: unknown;
  new: unknown;
  /** owner / access_members 里出现的用户 id → 名字 */
  users: Record<string, string>;
  created_at: string;
}

export interface RevisionPage {
  revisions: EmployeeRevision[];
  has_more: boolean;
  next_cursor: string | null;
}

export const revisionApi = {
  list: (employeeId: string, before?: string | null) =>
    teamApi.get<RevisionPage>(
      `/team/v1/employees/${encodeURIComponent(employeeId)}/revisions?limit=50${before ? `&before=${encodeURIComponent(before)}` : ''}`,
    ),
};

/** 环境变量、MCP 只记键名：哪些加了 / 删了 / 改了 */
export interface KeyChanges {
  added: string[];
  removed: string[];
  changed: string[];
}

export const REDACTED_FIELDS = new Set(['custom_env', 'mcp_config']);

export function keyChanges(rev: EmployeeRevision): KeyChanges | null {
  if (!REDACTED_FIELDS.has(rev.field) || rev.action !== 'update') return null;
  const n = (rev.new ?? {}) as Partial<KeyChanges>;
  return { added: n.added ?? [], removed: n.removed ?? [], changed: n.changed ?? [] };
}

/** 旧值新值都是字符串、且有换行或很长：给逐行差异，不在一行里并排 */
export function isLongText(rev: EmployeeRevision): boolean {
  const long = (v: unknown) => typeof v === 'string' && (v.includes('\n') || v.length > 120);
  return (typeof rev.old === 'string' || rev.old == null) && (typeof rev.new === 'string' || rev.new == null) && (long(rev.old) || long(rev.new));
}

export interface DiffLine {
  kind: 'add' | 'del' | 'same';
  text: string;
}

export function lineDiff(before: string, after: string): DiffLine[] {
  const out: DiffLine[] = [];
  // 末行补上换行，免得「c」和「c\n」被当成两行不同
  const close = (text: string) => (text && !text.endsWith('\n') ? `${text}\n` : text);
  for (const part of diffLines(close(before), close(after))) {
    const kind = part.added ? 'add' : part.removed ? 'del' : 'same';
    const lines = part.value.replace(/\n$/, '').split('\n');
    for (const text of lines) out.push({ kind, text });
  }
  return out;
}

/**
 * 一行能看懂的值。`label(key)` 处理要翻译的词：`unset`（空 / 未设置）、`on`、`off`、`skillOff`、`access.<档>`、`effort.<档>`。
 * 用户 id 换成名字；Skills 列名字，停用的标出来。
 */
export function formatValue(rev: EmployeeRevision, value: unknown, label: (key: string) => string): string {
  if (value === null || value === undefined || value === '') return label('unset');
  switch (rev.field) {
    case 'owner':
      return rev.users[String(value)] || String(value);
    case 'access_members': {
      const ids = value as string[];
      return ids.length ? ids.map((id) => rev.users[id] || id).join(', ') : label('unset');
    }
    case 'access':
      return label(`access.${String(value)}`);
    case 'effort':
      return label(`effort.${String(value)}`);
    case 'skills':
    case 'mcp_library': {
      // Skill 与库里的 MCP 都是 {name, enabled}，停用的标出来
      const items = value as { name: string; enabled: boolean }[];
      return items.length ? items.map((s) => (s.enabled ? s.name : `${s.name} ${label('skillOff')}`)).join(', ') : label('unset');
    }
    case 'starters': {
      const starters = value as { label: string }[];
      return starters.length ? starters.map((s) => s.label).join(', ') : label('unset');
    }
    default:
      if (typeof value === 'boolean') return label(value ? 'on' : 'off');
      if (Array.isArray(value)) return value.length ? value.join(', ') : label('unset');
      return String(value);
  }
}
