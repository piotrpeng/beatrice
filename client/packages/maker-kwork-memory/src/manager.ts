/**
 * 执行节点上的 MakerMemoryManager:以 operator 身份跑,记忆落在 operator 自己的
 * `state/maker-memory/<分区>/`,和桌面本机的目录布局、分区键、文件格式一致。
 *
 * 没有 owner 切换(进程本身就是那个 operator),没有原生记忆联动(Claude / Codex
 * 的原生记忆由桌面按设置关),也没有审查模型可调 —— memory_review 改成把审查
 * 提示词连同全部条目交还给调用方 agent 自己审。
 */

import os from 'node:os';
import path from 'node:path';

import {
  MakerMemoryManager,
  buildMemoryReviewPrompt,
  type MemoryRecord,
} from '@cindy/maker-core/memory';
import type { Logger } from '@cindy/maker-core';

import { openSqlite } from './sqlite.js';

/** operator 的 `state/`:HOME 是 `<personal_root>/home`,与 Server 的 ssh_target 同口径。 */
export function operatorStateDir(home: string = os.homedir()): string {
  return path.join(path.dirname(home), 'state');
}

/** stdout 留给 MCP 帧和 CLI 的 JSON 结果,日志一律走 stderr。 */
export function createStderrLogger(scope = 'kwork-memory'): Logger {
  const write = (level: string) => (msg: string, ctx?: Record<string, unknown>) => {
    process.stderr.write(`[${scope}] ${level} ${msg}${ctx ? ` ${JSON.stringify(ctx)}` : ''}\n`);
  };
  return {
    trace: () => {},
    debug: () => {},
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    fatal: write('fatal'),
    child: (sub) => createStderrLogger(`${scope}:${sub}`),
  };
}

class NodeMemoryManager extends MakerMemoryManager {
  override async runReview(scopeKey: string): Promise<{ suggestions: string }> {
    const records: MemoryRecord[] = await (await this.getStore(scopeKey)).list();
    if (records.length === 0) return { suggestions: 'No memories in this workdir yet.' };
    return {
      suggestions: [
        'No reviewer model runs on the server. Review the memories below yourself, then call memory_delete / memory_consolidate as needed.',
        '',
        buildMemoryReviewPrompt(records),
      ].join('\n'),
    };
  }
}

export function createNodeMemoryManager(stateDir: string, logger: Logger): MakerMemoryManager {
  return new NodeMemoryManager({
    basePath: stateDir,
    sqliteFactory: openSqlite,
    agents: {},
    logger,
    initialEnabled: true,
  });
}
