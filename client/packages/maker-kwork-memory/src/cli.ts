/**
 * Server 的 `memory` RPC 调过来的一次性命令:stdin 一个 JSON 请求,stdout 一个 JSON
 * 结果。进程由节点以 operator 身份起,读写的是 operator 自己的 state/maker-memory。
 *
 *  - index  {scope}        该分区的 MEMORY.md(会话启动时拼进系统提示词)
 *  - export {}             全部分区的全部条目(learn 的用户画像)
 *  - import {partitions}   桌面本机记忆并进来(迁移)
 *  - delete {scope, filename} 删一条
 *  - reset  {}             清空全部记忆(设置页「重置」)
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { MemoryError, type MakerMemoryManager, type MemoryRecord } from '@cindy/maker-core/memory';

import { importPartition, type ImportPartition } from './import.js';

export type CliResult = { ok: true; data: unknown } | { ok: false; code: string; message: string };

export interface ExportedPartition {
  scope: string;
  records: Array<Pick<MemoryRecord, 'filename' | 'frontmatter' | 'body'>>;
}

function badRequest(message: string): CliResult {
  return { ok: false, code: 'bad_params', message };
}

function isPartition(v: unknown): v is ImportPartition {
  if (!v || typeof v !== 'object') return false;
  const p = v as { scope?: unknown; files?: unknown };
  return (
    typeof p.scope === 'string' &&
    p.scope.length > 0 &&
    Array.isArray(p.files) &&
    p.files.every(
      (f) => f && typeof f === 'object' && typeof f.filename === 'string' && typeof f.content === 'string',
    )
  );
}

async function listScopes(stateDir: string): Promise<string[]> {
  const root = path.join(stateDir, 'maker-memory');
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    return [];
  }
  const scopes: string[] = [];
  for (const entry of entries) {
    try {
      const meta = JSON.parse(await fs.readFile(path.join(root, entry, 'meta.json'), 'utf8')) as {
        absPath?: unknown;
      };
      if (typeof meta.absPath === 'string' && meta.absPath) scopes.push(meta.absPath);
    } catch {
      // 没有 meta.json 的目录不是一个分区
    }
  }
  return scopes;
}

export async function runCli(
  request: unknown,
  manager: MakerMemoryManager,
  stateDir: string,
): Promise<CliResult> {
  const req = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>;
  try {
    switch (req.op) {
      case 'index': {
        const scope = req.scope;
        if (typeof scope !== 'string' || !scope) return badRequest('scope required');
        return { ok: true, data: { index: await (await manager.getStore(scope)).getIndex() } };
      }
      case 'export': {
        const partitions: ExportedPartition[] = [];
        for (const scope of await listScopes(stateDir)) {
          const records = await (await manager.getStore(scope)).list();
          partitions.push({
            scope,
            records: records.map(({ filename, frontmatter, body }) => ({ filename, frontmatter, body })),
          });
        }
        return { ok: true, data: { partitions } };
      }
      case 'import': {
        const partitions = req.partitions;
        if (!Array.isArray(partitions) || !partitions.every(isPartition)) {
          return badRequest('partitions must be [{scope, files:[{filename, content}]}]');
        }
        const reports = [];
        for (const partition of partitions) reports.push(await importPartition(manager, stateDir, partition));
        return { ok: true, data: { reports } };
      }
      case 'delete': {
        const { scope, filename } = req;
        if (typeof scope !== 'string' || !scope || typeof filename !== 'string' || !filename) {
          return badRequest('scope and filename required');
        }
        await (await manager.getStore(scope)).delete(filename);
        return { ok: true, data: { deleted: filename } };
      }
      case 'reset':
        return { ok: true, data: await manager.resetAll() };
      default:
        return badRequest(`unknown op: ${String(req.op)}`);
    }
  } catch (e) {
    if (e instanceof MemoryError) return { ok: false, code: `memory_${e.code}`, message: e.message };
    return { ok: false, code: 'memory_internal', message: e instanceof Error ? e.message : String(e) };
  }
}
