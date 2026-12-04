/**
 * Kwork Q 版立绘：success / failure / neutral。
 *
 * 源文件在 resources/chibi/chibi-*@2x.png。角落 toast 和登录回调页都是独立 HTML，
 * 读盘转成 data URI 后内嵌，不走 renderer bundle。
 */

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { LOGIN_CALLBACK_CHIBI } from './loginCallbackAssets';

export type ChibiVisualKind = 'success' | 'failure' | 'neutral';

const FILE_BY_KIND: Record<ChibiVisualKind, string> = {
  success: 'chibi-success@2x.png',
  failure: 'chibi-failure@2x.png',
  neutral: 'chibi-neutral@2x.png',
};

const cache = new Map<ChibiVisualKind, string>();

export function resolveChibiAssetDir(): string {
  const candidates = [
    path.join(process.resourcesPath ?? '', 'chibi'),
    // forge 把 main 打进 .vite/build/index.js 时 __dirname = apps/desktop/.vite/build
    path.join(__dirname, '../../resources/chibi'),
    // 单测 / 未打包源码：本文件在 src/main/assets
    path.join(__dirname, '../../../resources/chibi'),
    path.join(app.getAppPath(), 'resources', 'chibi'),
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, FILE_BY_KIND.success))) return dir;
  }
  return candidates[1] ?? candidates[0]!;
}

export function getChibiVisualDataUri(kind: ChibiVisualKind): string {
  const cached = cache.get(kind);
  if (cached) return cached;

  const filePath = path.join(resolveChibiAssetDir(), FILE_BY_KIND[kind]);
  try {
    const bytes = fs.readFileSync(filePath);
    if (bytes.length > 0) {
      const uri = `data:image/png;base64,${bytes.toString('base64')}`;
      cache.set(kind, uri);
      return uri;
    }
  } catch {
    // 缺文件时回落到旧内嵌图，避免角落窗整页空白。
  }
  return LOGIN_CALLBACK_CHIBI[kind];
}
