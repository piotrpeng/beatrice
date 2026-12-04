/**
 * apps/desktop/src/main/maker-host/server-memory.ts
 *
 * AWB 项目 / `ssh://` 项目的 Kwork 记忆存在 Server 上 (operator 自己的
 * `state/maker-memory/`, 见 awb_node/tools/memory.py)。agent 读写走执行节点上的
 * kwork_memory bundle, 不经过桌面; 桌面只经 `memory` RPC 做三件事:
 *  - 会话启动时取 MEMORY.md 索引拼进系统提示词
 *  - 设置页「重置记忆」
 *  - learn 的用户画像读全部条目
 *
 * 升级前这些分区存在本机 `<owner 根>/maker-memory/`。第一次用到时 (任一上面的
 * 操作之前) 把它们并进 Server, 成功后挪到 `maker-memory-migrated/` 留作备份, 不再
 * 读取; 每个账号每台电脑一次, 用标记文件记住。Server 端合并可以重复跑, 中途失败
 * 下次接着传即可。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { isServerMemoryScopeKey, type ServerMemoryBackend } from '@cindy/maker-core';

import { requireAwbClient } from '../awb/sessionBridge.js';
import { createLogger } from '../logger.js';

const log = createLogger('server-memory');

const LOCAL_MEMORY_DIR = 'maker-memory';
const MIGRATED_DIR = 'maker-memory-migrated';
const MIGRATION_MARKER = '.maker-memory-server-v1.json';
const MEMORY_RPC_TIMEOUT_MS = 90_000;

export interface ServerMemoryRecord {
  filename: string;
  frontmatter: { title: string; description: string; type: string; updatedAt: string };
  body: string;
}

export interface ServerMemoryPartition {
  scope: string;
  records: ServerMemoryRecord[];
}

export interface ServerMemoryDeps {
  /** 当前账号的本机数据根 (`<userData>/owners/<hash>`); null = 未登录 / 切换中。 */
  resolveOwnerRoot: () => string | null;
  rpc?: (params: Record<string, unknown>) => Promise<unknown>;
}

function defaultRpc(params: Record<string, unknown>): Promise<unknown> {
  return requireAwbClient().rpc('memory', params, { timeoutMs: MEMORY_RPC_TIMEOUT_MS });
}

interface LocalPartition {
  dirName: string;
  scope: string;
  files: Array<{ filename: string; content: string }>;
}

async function readLocalServerPartitions(memoryRoot: string): Promise<LocalPartition[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(memoryRoot);
  } catch {
    return [];
  }
  const partitions: LocalPartition[] = [];
  for (const dirName of entries) {
    const dir = path.join(memoryRoot, dirName);
    let scope: unknown;
    try {
      scope = (JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8')) as { absPath?: unknown })
        .absPath;
    } catch {
      continue;
    }
    if (typeof scope !== 'string' || !isServerMemoryScopeKey(scope)) continue;
    const files: LocalPartition['files'] = [];
    for (const filename of await fs.readdir(dir)) {
      if (!filename.endsWith('.md') || filename === 'MEMORY.md') continue;
      files.push({ filename, content: await fs.readFile(path.join(dir, filename), 'utf8') });
    }
    partitions.push({ dirName, scope, files });
  }
  return partitions;
}

export function createServerMemoryBackend(deps: ServerMemoryDeps): ServerMemoryBackend & {
  exportAll(): Promise<ServerMemoryPartition[]>;
} {
  const rpc = deps.rpc ?? defaultRpc;
  const migrations = new Map<string, Promise<void>>();

  async function migrate(ownerRoot: string): Promise<void> {
    const marker = path.join(ownerRoot, MIGRATION_MARKER);
    try {
      await fs.access(marker);
      return;
    } catch {
      // 还没迁过
    }
    const memoryRoot = path.join(ownerRoot, LOCAL_MEMORY_DIR);
    const partitions = await readLocalServerPartitions(memoryRoot);
    let files = 0;
    for (const partition of partitions) {
      // 一个分区一次请求:单条正文 8KB 封顶, 一个分区的量远到不了 RPC 上限。
      await rpc({
        op: 'import',
        partitions: [{ scope: partition.scope, files: partition.files }],
      });
      const backup = path.join(ownerRoot, MIGRATED_DIR, partition.dirName);
      await fs.mkdir(path.dirname(backup), { recursive: true });
      await fs.rm(backup, { recursive: true, force: true });
      await fs.rename(path.join(memoryRoot, partition.dirName), backup);
      files += partition.files.length;
    }
    await fs.writeFile(
      marker,
      JSON.stringify({ migratedAt: new Date().toISOString(), partitions: partitions.length, files }),
      'utf8',
    );
    log.info('local memory migrated to server', { partitions: partitions.length, files });
  }

  /**
   * 迁过就有标记文件, 之后每次只多一次 stat。同一账号并发的几次调用合并成一次迁移;
   * 失败不写标记, 下次调用重试。
   */
  function ensureMigrated(): Promise<void> {
    const ownerRoot = deps.resolveOwnerRoot();
    if (!ownerRoot) return Promise.reject(new Error('memory: owner scope unavailable'));
    let pending = migrations.get(ownerRoot);
    if (!pending) {
      pending = migrate(ownerRoot)
        .catch((e: unknown) => {
          log.warn('local memory migration failed; will retry', { error: String(e) });
          throw e;
        })
        .finally(() => migrations.delete(ownerRoot));
      migrations.set(ownerRoot, pending);
    }
    return pending;
  }

  return {
    async getIndex(scopeKey) {
      await ensureMigrated();
      const data = (await rpc({ op: 'index', scope: scopeKey })) as { index?: unknown };
      return typeof data?.index === 'string' ? data.index : '';
    },
    async resetAll() {
      await ensureMigrated();
      const data = (await rpc({ op: 'reset' })) as { removedCount?: unknown };
      // 「重置」之后迁移留下的本机备份也不该还在。
      const ownerRoot = deps.resolveOwnerRoot();
      if (ownerRoot) await fs.rm(path.join(ownerRoot, MIGRATED_DIR), { recursive: true, force: true });
      return { removedCount: typeof data?.removedCount === 'number' ? data.removedCount : 0 };
    },
    async exportAll() {
      await ensureMigrated();
      const data = (await rpc({ op: 'export' })) as { partitions?: unknown };
      return Array.isArray(data?.partitions) ? (data.partitions as ServerMemoryPartition[]) : [];
    },
  };
}

export type DesktopServerMemoryBackend = ReturnType<typeof createServerMemoryBackend>;

let installed: DesktopServerMemoryBackend | null = null;

/** maker-memory-host 装配 manager 时登记; learn 画像要读全部条目时经 getServerMemoryBackend 取。 */
export function installServerMemoryBackend(backend: DesktopServerMemoryBackend): DesktopServerMemoryBackend {
  installed = backend;
  return backend;
}

export function getServerMemoryBackend(): DesktopServerMemoryBackend | null {
  return installed;
}
