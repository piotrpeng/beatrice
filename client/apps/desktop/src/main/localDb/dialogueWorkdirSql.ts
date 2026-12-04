/**
 * `isDialogueWorkdir(workingDir, sessionId)`(@cindy/maker-shared/dialogue-workdir)的 SQLite 等价谓词,
 * 供列表过滤 / 批量查询在 SQL 侧判断「是否对话」:无目录、AWB `default`,
 * 或本机老对话的管理目录 `…/YYYY-MM-DD/<sessionId>`。
 *
 * 用 GLOB 而非 LIKE:LIKE 默认忽略大小写,会把 `AWB://Default` 也判成对话。
 */
export function dialogueWorkdirSql(workingDirCol: string, sessionIdCol: string): string {
  const wd = `rtrim(${workingDirCol}, '/\\')`;
  return `(
    trim(coalesce(${workingDirCol}, '')) = ''
    OR trim(${workingDirCol}) IN ('default', 'awb://default')
    OR trim(${workingDirCol}) GLOB 'awb://default[/\\]*'
    OR (
      substr(${wd}, -length(${sessionIdCol})) = ${sessionIdCol}
      AND substr(${wd}, -(length(${sessionIdCol}) + 12), 12)
        GLOB '[/\\][0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9][/\\]'
    )
  )`;
}
