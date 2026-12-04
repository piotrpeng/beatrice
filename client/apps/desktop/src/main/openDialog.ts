import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  dialog,
  type BaseWindow,
  type OpenDialogOptions,
  type OpenDialogReturnValue,
  type SaveDialogOptions,
  type SaveDialogReturnValue,
} from 'electron';

/**
 * 验收用例预设文件框结果的文件名，放在 userData 下。打开框读 `{ "filePaths": ["C:\\..."] }`，
 * 「另存为」框读 `{ "filePath": "C:\\..." }`。只在非打包版生效，读到即删（一次性）；原生文件框
 * Playwright 点不了，靠它绕过。
 */
export const DIALOG_RESPONSE_FILE = 'acc-dialog-response.json';

function takeInjectedResponse(): Record<string, unknown> | null {
  // 只认显式的 false：真 Electron 恒为布尔值，各测试的 electron mock 没这个字段时不碰磁盘。
  if (app.isPackaged !== false) return null;
  const file = path.join(app.getPath('userData'), DIALOG_RESPONSE_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  fs.rmSync(file, { force: true });
  return JSON.parse(raw) as Record<string, unknown>;
}

/** 所有给渲染层用的打开文件 / 文件夹框都走这里，替代 `dialog.showOpenDialog`。 */
export async function showOpenDialog(
  win: BaseWindow | null | undefined,
  options: OpenDialogOptions,
): Promise<OpenDialogReturnValue> {
  const injected = takeInjectedResponse();
  if (injected) {
    const filePaths = injected.filePaths;
    if (!Array.isArray(filePaths) || !filePaths.every((p) => typeof p === 'string')) {
      throw new Error(`${DIALOG_RESPONSE_FILE}: filePaths must be a string array`);
    }
    return { canceled: false, filePaths };
  }
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
}

/** 「另存为」框，同一个预设文件，替代 `dialog.showSaveDialog`。 */
export async function showSaveDialog(
  win: BaseWindow | null | undefined,
  options: SaveDialogOptions,
): Promise<SaveDialogReturnValue> {
  const injected = takeInjectedResponse();
  if (injected) {
    if (typeof injected.filePath !== 'string') {
      throw new Error(`${DIALOG_RESPONSE_FILE}: filePath must be a string`);
    }
    return { canceled: false, filePath: injected.filePath };
  }
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options);
}
