/**
 * Team 里显示时间、新建自动化 / 唤醒默认用的时区（照 Multica useViewingTimezone）：
 * 「设置 → 个人资料」里选了就用它，没选跟随系统。偏好由 useTeamMe 取到 / 保存后写进来。
 */
let preferred = '';

export function setPreferredTimezone(tz: string | undefined): void {
  preferred = tz ?? '';
}

/** 个人资料里选的时区，没选为空串 */
export function preferredTimezone(): string {
  return preferred;
}

export function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function teamTimezone(): string {
  return preferred || systemTimezone();
}
