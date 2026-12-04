import { taskTagNameKey, type TaskTag } from '@cindy/maker-shared/task-tags';

type TFunc = (key: string, options?: Record<string, unknown>) => string;

/** 预置与初始颜色标签在用户改名前按界面语言显示;其余显示用户起的名字。 */
export function taskTagDisplayName(tag: TaskTag, t: TFunc): string {
  const key = taskTagNameKey(tag);
  return key ? t(key) : tag.name;
}
