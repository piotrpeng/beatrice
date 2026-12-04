/**
 * AWB / ssh:// Claude 会话的 daemon query 起来时有没有挂 `kwork_team`。
 *
 * MCP 条目是 query 启动时定的，桌面重启后 attach 回去不会补挂。开关从关到开后，
 * openAwbCcQueryFactory 对比这里的记录，没挂过就走 forceFreshQuery 重起。
 * 无记录（升级前起的会话）按没挂过算。
 */

import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';

let cache: Record<string, true> | null = null;

function filePath(): string {
  return path.join(app.getPath('userData'), 'awb-cc-solo-team-mounted.json');
}

function readAll(): Record<string, true> {
  if (cache) return cache;
  const out: Record<string, true> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(), 'utf-8')) as unknown;
    if (raw && typeof raw === 'object') {
      for (const [sessionId, v] of Object.entries(raw as Record<string, unknown>)) {
        if (v === true) out[sessionId] = true;
      }
    }
  } catch {
    // 文件不存在或损坏按空处理,下次写入覆盖。
  }
  cache = out;
  return out;
}

export function wasAwbCcSoloTeamMounted(sessionId: string): boolean {
  return readAll()[sessionId] === true;
}

export function writeAwbCcSoloTeamMounted(sessionId: string, mounted: boolean): void {
  const next = { ...readAll() };
  if (mounted) next[sessionId] = true;
  else delete next[sessionId];
  const file = filePath();
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
  cache = next;
}
