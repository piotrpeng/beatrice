/**
 * 导入的本机会话在 Server 上原生续接。
 *
 * 本机原生记录按引擎传到 Server，再调用 session_set_resume 绑定原生编号。
 * 节点按需为 Codex 生成使用当前供应商的续接副本，保留原始记录和工具调用。
 *
 * 落点与 Server 端同口径:
 *  - Codex:`$CODEX_HOME/sessions/<年>/<月>/<日>/rollout-…-<threadId>.jsonl`,按 threadId
 *    查找(`codex_host.py` 的 `_CODEX_HOME_REL`);
 *  - Claude:`<claude-home>/projects/<工作区路径非字母数字换成 ->/<uuid>.jsonl`
 *    (`workflow_progress.py` 的 `project_slug`)。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { parseAwbWorkdir } from '../../shared/awbProfile.js';
import { createAwbNodeClient } from './controlPlane.js';
import { awbUploadSourceFromBufferFile } from './fsBridge.js';
import { AwbHttpError } from './httpClient.js';
import { ensureAwbServerSession, type AwbSessionEngine } from './chatTransport.js';

/** 引擎目录相对 personal_root 的位置(Server 上 operator HOME = `<personal_root>/home`)。 */
const ENGINE_HOME = {
  codex: 'home/.xdt-server/v1/codex-home',
  claude: 'home/.xdt-server/v1/claude-home',
} as const satisfies Record<AwbSessionEngine, string>;

const ROLLOUT_DATE_RE = /^rollout-(\d{4})-(\d{2})-(\d{2})T/;

/** Server 上这份会话记录该放的绝对路径。 */
export function serverTranscriptPath(args: {
  engine: AwbSessionEngine;
  personalRoot: string;
  workspacePath: string;
  nativeId: string;
  localPath: string;
}): string {
  const home = path.posix.join(args.personalRoot, ENGINE_HOME[args.engine]);
  if (args.engine === 'codex') {
    // rollout 文件名本身带日期和 threadId,原样沿用;日期目录取自文件名。win32 版
    // basename 两种分隔符都认,本机是 Windows 还是 macOS 都取得对。
    const name = path.win32.basename(args.localPath);
    const date = ROLLOUT_DATE_RE.exec(name);
    if (!date || !name.endsWith(`-${args.nativeId}.jsonl`)) {
      throw new Error(`unexpected Codex rollout file name: ${name}`);
    }
    return path.posix.join(home, 'sessions', date[1], date[2], date[3], name);
  }
  const slug = args.workspacePath.replace(/[^a-zA-Z0-9]/g, '-');
  return path.posix.join(home, 'projects', slug, `${args.nativeId}.jsonl`);
}

export async function placeImportedSessionOnServer(args: {
  desktopSessionId: string;
  engine: AwbSessionEngine;
  nativeId: string;
  localPath: string;
  workingDir: string;
}): Promise<void> {
  const c = createAwbNodeClient();
  const who = await c.whoami();
  const ws = await c.rpc<{ path?: string }>('workspace_get', { name: parseAwbWorkdir(args.workingDir) });
  const personalRoot = typeof who.personal_root === 'string' ? who.personal_root : '';
  const workspacePath = (ws?.path ?? '').replace(/\/+$/, '');
  if (!personalRoot || !workspacePath) {
    throw new Error('Server did not report the operator root or workspace path');
  }
  const target = serverTranscriptPath({ ...args, personalRoot, workspacePath });
  const { size } = await fs.stat(args.localPath);
  try {
    await c.fsOperatorPut(null, target, awbUploadSourceFromBufferFile(args.localPath, size), false);
  } catch (err) {
    // 同一条会话再导入一次:Server 上那份可能已经接着聊过,比本机的新,不覆盖。
    if (!(err instanceof AwbHttpError && err.code === 'fs_exists')) throw err;
  }
  const awbSessionId = await ensureAwbServerSession(args.desktopSessionId, args.workingDir, args.engine);
  await c.rpc('session_set_resume', { session_id: awbSessionId, resume_id: args.nativeId });
}
