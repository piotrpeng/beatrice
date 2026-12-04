export const IDLE_ARCHIVE_DAYS = [7, 14, 30, 90, 180] as const;
export type IdleArchiveDays = typeof IDLE_ARCHIVE_DAYS[number];
