/**
 * AWB / ssh:// Claude 会话的 daemon query 是按哪个模型起的 —— 跨桌面重启可判的事实。
 *
 * daemon query 在 Server 上常驻,桌面重启后 attach 回去时模型是启动时定的,启动参数里的
 * 新模型不会生效。openAwbCcQueryFactory 打开会话前拿这里的记录对比期望模型,不一致就
 * 走 forceFreshQuery 杀掉旧 query 重起(resume 接上历史)。无记录(升级前起的会话)不判。
 */

import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';

type AppliedModels = Record<string, string>;

let cache: AppliedModels | null = null;

function filePath(): string {
  return path.join(app.getPath('userData'), 'awb-cc-applied-model.json');
}

function readAll(): AppliedModels {
  if (cache) return cache;
  const out: AppliedModels = {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(), 'utf-8')) as unknown;
    if (raw && typeof raw === 'object') {
      for (const [sessionId, model] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof model === 'string' && model.length > 0) out[sessionId] = model;
      }
    }
  } catch {
    // 文件不存在或损坏按空处理,下次写入覆盖。
  }
  cache = out;
  return out;
}

export function readAwbCcAppliedModel(sessionId: string): string | null {
  return readAll()[sessionId] ?? null;
}

export function writeAwbCcAppliedModel(sessionId: string, model: string): void {
  const next = { ...readAll(), [sessionId]: model };
  const file = filePath();
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
  cache = next;
}
