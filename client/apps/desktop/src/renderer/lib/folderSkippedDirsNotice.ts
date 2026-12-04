/**
 * 本机文件夹打包上传后，把整个没传的目录告诉用户（依赖、缓存、被 `.gitignore`
 * 忽略的产物）。Solo「新建项目」和 Team「从本机文件夹导入技能」共用。
 */

import { toast } from '@/lib/toast';

const SHOWN_DIRS = 5;

/** `t` 可以来自任何命名空间的 useTranslation：文案固定从 common 取。 */
export function notifySkippedDirs(
  skippedDirs: readonly string[],
  t: (key: string, opts?: { defaultValue?: string; [k: string]: unknown }) => string,
): void {
  if (skippedDirs.length === 0) return;
  const shown = skippedDirs.slice(0, SHOWN_DIRS).join(', ');
  toast.info(
    t('folderUpload.skippedDirs', {
      ns: 'common',
      defaultValue: '没有上传 {{count}} 个目录：{{dirs}}（依赖、缓存或被 .gitignore 忽略的产物）',
      count: skippedDirs.length,
      dirs: skippedDirs.length > SHOWN_DIRS ? `${shown} …` : shown,
    }),
    { duration: 8000 },
  );
}
