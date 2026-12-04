/**
 * 手动新建员工的表单草稿（照 Multica use-manual-draft-sync）：按「团队空间 + 当前用户」存在 localStorage，
 * 填到一半切走、关掉窗口，回来还是刚才填的；创建成功才清掉。和 AI 对话起草的表单另存在 Server，不走这里。
 */
import { EMPTY_DRAFT, type EmployeeDraft } from './types';

const key = (spaceId: string, ownerId: string) => `team.employeeDraft.${spaceId}.${encodeURIComponent(ownerId)}`;

/** 除了随机头像和自动填上的模型、思考强度以外一个字都没填 */
const BLANK_OVERRIDE = { avatar: '', model: '', effort: '' };
const isBlank = (d: EmployeeDraft) => JSON.stringify({ ...d, ...BLANK_OVERRIDE }) === JSON.stringify({ ...EMPTY_DRAFT, ...BLANK_OVERRIDE });

export function loadManualDraft(spaceId: string, ownerId: string): EmployeeDraft | null {
  try {
    const raw = JSON.parse(localStorage.getItem(key(spaceId, ownerId)) ?? 'null');
    return raw && typeof raw === 'object' ? { ...EMPTY_DRAFT, ...raw } : null;
  } catch {
    return null;
  }
}

/** 去掉团队空间里已经不存在的 skill（草稿是之前存的，中间可能被删了）；没有要去掉的就原样返回。 */
export function dropMissingSkills(draft: EmployeeDraft, liveSkillIds: readonly string[]): EmployeeDraft {
  const ids = draft.skill_ids ?? [];
  const live = new Set(liveSkillIds);
  const kept = ids.filter((id) => live.has(id));
  return kept.length === ids.length ? draft : { ...draft, skill_ids: kept };
}

/** 空白表单不存（顺手清掉旧的）；存不下就不存 */
export function saveManualDraft(spaceId: string, ownerId: string, draft: EmployeeDraft): void {
  try {
    if (isBlank(draft)) localStorage.removeItem(key(spaceId, ownerId));
    else localStorage.setItem(key(spaceId, ownerId), JSON.stringify(draft));
  } catch {
    // 存不下就不记
  }
}

export function clearManualDraft(spaceId: string, ownerId: string): void {
  try {
    localStorage.removeItem(key(spaceId, ownerId));
  } catch {
    // ignore
  }
}
