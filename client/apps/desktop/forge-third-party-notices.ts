// Modified by the Kwork project.
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * 桌面第三方声明文件名。客户端只发 win32-x64，生成器也只产出这一份。
 */
export const DESKTOP_NOTICE_NAME = 'desktop-win.txt';
export const DESKTOP_RESTRICTED_NOTICE_NAME = 'desktop-win-restricted.txt';

/** 返回 electron-packager 产物内实际的 resources 目录。 */
export function packagedResourcesPath(buildPath: string, macAppName?: string): string {
  if (!macAppName) return path.join(buildPath, 'resources');

  // Packager uses the temporary Electron.app during copy and the branded app after packaging.
  const appPath = buildPath.endsWith('.app')
    ? buildPath
    : [macAppName, 'Electron']
        .map((name) => path.join(buildPath, name + '.app'))
        .find((candidate) => fs.existsSync(candidate));
  if (!appPath) throw new Error(`[forge] macOS application bundle missing under ${buildPath}`);
  return path.join(appPath, 'Contents', 'Resources');
}

/** 把 Windows 声明覆盖进 packaged resources，makers 会原样打包。 */
export function stagePackagedThirdPartyNotices(
  buildPath: string,
  noticesRoot = path.join(__dirname, '..', '..', 'docs', 'legal', 'notices'),
): string {
  const resourcesDir = packagedResourcesPath(buildPath);
  if (!fs.existsSync(resourcesDir)) {
    throw new Error(`[forge:postPackage] packaged resources missing: ${resourcesDir}`);
  }

  const pairs = [
    [
      path.join(noticesRoot, DESKTOP_NOTICE_NAME),
      path.join(resourcesDir, 'THIRD-PARTY-NOTICES.txt'),
    ],
    [
      path.join(noticesRoot, DESKTOP_RESTRICTED_NOTICE_NAME),
      path.join(resourcesDir, 'THIRD-PARTY-RESTRICTED.txt'),
    ],
  ] as const;
  for (const [source, destination] of pairs) {
    if (!fs.existsSync(source)) {
      throw new Error(
        `[forge:postPackage] third-party notice missing: ${source}; run bun run licenses:generate`,
      );
    }
    fs.copyFileSync(source, destination);
  }
  return DESKTOP_NOTICE_NAME;
}
