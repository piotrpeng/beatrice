/**
 * Team Skills 的类型与小工具（控制面接口见 server/control-plane/awb_cp/team/skills.py）。
 */
import type { TFunction } from 'i18next';

import { matchesPinyin } from '../employees/activity';
import { decodeTeamError } from '../api';

export type SkillOriginType = 'github' | 'skills_sh' | 'clawhub' | 'runtime_local' | 'solo';

export interface SkillOrigin {
  type: SkillOriginType;
  source_url?: string;
  employee_id?: string;
  provider?: string;
  source_path?: string;
}

export interface TeamSkill {
  id: string;
  space_id: string;
  name: string;
  description: string;
  origin: SkillOrigin | null;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  /** 第 29 项：当前版本号，每次保存 +1 */
  version: number;
  employee_count: number;
  can_manage: boolean;
  labels: SkillLabel[];
}

/** resource_type=skill 的标签 */
export interface SkillLabel {
  id: string;
  space_id: string;
  name: string;
  color: string;
  description: string;
}

/** 数字员工工位里自带的 skill（GET /employees/{id}/local-skills） */
export interface LocalSkill {
  name: string;
  description: string;
  provider: string;
  path: string;
  disabled: boolean;
}

export interface SkillFile {
  id: string;
  path: string;
  content: string;
  size: number;
}

export interface SkillEmployee {
  id: string;
  name: string;
  enabled: boolean;
  can_manage: boolean;
}

/** 选 Skill 的列表里搜：名称、说明里包含，或名称拼音匹配 */
export function filterSkills<T extends { name: string; description?: string | null }>(skills: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return skills;
  return skills.filter((s) => s.name.toLowerCase().includes(q) || (s.description ?? '').toLowerCase().includes(q) || matchesPinyin(s.name, q));
}

export interface TeamSkillDetail extends TeamSkill {
  content: string;
  files: SkillFile[];
  employees: SkillEmployee[];
}

export interface EmployeeSkill {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  origin: SkillOrigin | null;
}

export interface ImportResult {
  status: 'created' | 'updated' | 'skipped';
  skill?: TeamSkillDetail;
}

export interface ExistingSkill {
  id: string;
  name: string;
  can_overwrite: boolean;
}

export type OnConflict = 'fail' | 'overwrite' | 'rename' | 'skip';

/** GET /skills/{id}/versions 的一行（不带正文） */
export interface SkillVersion {
  skill_id: string;
  version: number;
  name: string;
  /** member / employee / system（system = 有版本史之前的内容，升级时补的） */
  created_by_type: 'member' | 'employee' | 'system';
  created_by_id: string;
  created_by_name: string;
  run_id: string | null;
  restored_from_version: number | null;
  created_at: string;
  content_size: number;
  file_count: number;
}

export interface SkillSnapshot {
  name: string;
  description: string;
  content: string;
  files: { path: string; content: string }[];
}

/** GET /skills/{id}/versions/{v}：完整快照 */
export type SkillVersionDetail = SkillVersion & SkillSnapshot;

export interface SnapshotFileChange {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before: string;
  after: string;
}

export interface SnapshotChanges {
  meta: { field: 'name' | 'description'; before: string; after: string }[];
  files: SnapshotFileChange[];
}

/** 两份快照的差别：名称 / 描述，和 SKILL.md（排第一）+ 支持文件逐个比，没变的不列。 */
export function snapshotChanges(from: SkillSnapshot, to: SkillSnapshot): SnapshotChanges {
  const meta = (['name', 'description'] as const)
    .filter((field) => from[field] !== to[field])
    .map((field) => ({ field, before: from[field], after: to[field] }));
  const asMap = (s: SkillSnapshot) => new Map([[SKILL_MD, s.content], ...s.files.map((f) => [f.path, f.content] as const)]);
  const a = asMap(from);
  const b = asMap(to);
  const paths = [...new Set([...a.keys(), ...b.keys()])]
    .sort((x, y) => Number(y === SKILL_MD) - Number(x === SKILL_MD) || x.localeCompare(y));
  const files: SnapshotFileChange[] = [];
  for (const path of paths) {
    const before = a.get(path);
    const after = b.get(path);
    if (before === after) continue;
    const kind = before === undefined ? 'added' : after === undefined ? 'removed' : 'changed';
    files.push({ path, kind, before: before ?? '', after: after ?? '' });
  }
  return { meta, files };
}

/** 保存时撞上别人刚存的新版本：返回服务端现在的版本号；不是这种错误返回 null。 */
export function versionConflictOf(error: unknown): number | null {
  const e = decodeTeamError(error);
  if (e.code !== 'skill_version_conflict') return null;
  const current = (e.data as { current_version?: unknown } | undefined)?.current_version;
  return typeof current === 'number' ? current : null;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return n < 1024 ** 3 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export const REFRESHABLE: SkillOriginType[] = ['github', 'skills_sh', 'clawhub'];
export const SKILL_MD = 'SKILL.md';

/** 来源文案的 key：没有托管来源（手动、压缩包）一律算「手动」。 */
export function originKey(origin: SkillOrigin | null | undefined): string {
  return `origin.${origin?.type ?? 'manual'}`;
}

/** 各托管来源的 source_url 允许指向的主机（照 Multica originSourceUrl）：不合格就不当链接，防止把任意地址伪装成 GitHub / Skills.sh / ClawHub */
const ORIGIN_HOSTS: Partial<Record<SkillOriginType, readonly string[]>> = {
  github: ['github.com', 'www.github.com'],
  skills_sh: ['skills.sh', 'www.skills.sh'],
  clawhub: ['clawhub.ai', 'www.clawhub.ai'],
};

/** 能当链接打开的来源地址：只收 http(s) 且主机和来源类型对得上，否则返回 null（当纯文字）。 */
export function originSourceUrl(origin: SkillOrigin | null | undefined): string | null {
  const hosts = origin && ORIGIN_HOSTS[origin.type];
  if (!origin || !hosts || !origin.source_url) return null;
  try {
    const url = new URL(origin.source_url);
    return (url.protocol === 'http:' || url.protocol === 'https:') && hosts.includes(url.hostname.toLowerCase()) ? origin.source_url : null;
  } catch {
    return null;
  }
}

export function skillErrorText(t: TFunction, error: unknown): string {
  const e = decodeTeamError(error);
  const base = t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
  // 超限时服务端写清了是哪一条（超出的个数、上限），接在固定文案后面（照 Multica #9823）
  return e.code === 'team_skill_too_large' && e.message ? `${base} ${e.message}` : base;
}

/** 导入撞名时服务端带回的已有 skill；不是撞名返回 null。 */
export function conflictOf(error: unknown): ExistingSkill | null {
  const e = decodeTeamError(error);
  if (e.code !== 'team_skill_name_taken') return null;
  const data = e.data as { existing_skill?: ExistingSkill } | undefined;
  return data?.existing_skill ?? null;
}

/**
 * Markdown 里的相对链接（`[tests.md](tests.md)`、`./refs/a.md#x`、`../b.md`）按 from 所在目录解析成 skill 内的文件路径；
 * 带协议、绝对路径、纯锚点、越出 skill 根目录或不是这个 skill 里的文件都返回 null（交给默认链接渲染）。
 */
export function skillLinkTarget(href: string, from: string, paths: readonly string[]): string | null {
  if (!href || /^([a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return null;
  let rel = href.split(/[?#]/)[0];
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return null;
  }
  const parts = from.split('/').slice(0, -1);
  for (const seg of rel.split('/')) {
    if (seg === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else if (seg && seg !== '.') {
      parts.push(seg);
    }
  }
  const path = parts.join('/');
  return paths.includes(path) ? path : null;
}

/** 编辑器空着时的占位按文件类型给：SKILL.md 写方法，文档写参考资料，脚本写脚本 */
export function placeholderKey(path: string): string {
  if (path === SKILL_MD) return 'detail.placeholder.skill';
  if (/\.(mdx?|txt)$/i.test(path)) return 'detail.placeholder.doc';
  if (/\.(sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|go)$/i.test(path)) return 'detail.placeholder.script';
  return 'detail.placeholder.file';
}

export function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => {
      const url = String(reader.result ?? '');
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}
