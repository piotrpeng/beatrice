// Modified by the Kwork project.
export const PROJECT_ICONS = ['code', 'book', 'rocket', 'chart', 'database', 'briefcase'] as const;
export type ProjectIcon = typeof PROJECT_ICONS[number];
export const MAX_PROJECT_ALIAS_LENGTH = 80;

export function isProjectIcon(value: unknown): value is ProjectIcon {
  return PROJECT_ICONS.some((icon) => icon === value);
}

/**
 * 用户自定义 Project 显示名。key 使用 Project identity key，避免同名目录互相覆盖。
 */
export interface ProjectAlias {
  projectKey: string;
  alias: string;
  icon?: ProjectIcon | null;
  updatedAt: string;
}
