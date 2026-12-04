/**
 * send_to_session create 的 working_dir 覆盖校验 —— AWB / SSH 项目分支。
 *
 * 本机会话走 {@link ./handoffWorkingDir.js} 的 fs.stat；那条路对 Server 上的会话
 * 无意义:桌面端 stat 的是用户本机,路径却在 Server 上(本机同名目录假阳性、Server
 * 合法目录假阴性)。Kwork 产品模式下 `awb://` 与 `ssh://` 两种工作区**都**跑在
 * Server 上，所以这里把校验搬到 Server 侧,用工作区账本 + fs RPC 判定。
 *
 * 软链不用在这里处理:Server 的 `resolve_under` 已经 `Path.resolve()` 解析软链，
 * 并要求解析后仍在工作区根内(escape 直接 fs_path_escape)。
 */

import { parseAwbWorkdirParts, awbServerWorkdir } from '../../shared/awbProfile.js';

export type AwbHandoffWorkingDirValidation =
  | { ok: true; dir: string }
  | { ok: false; message: string };

/** Server 侧探针。注入而非直接依赖 fsBridge，便于在没有活 Server 时测。 */
export interface AwbWorkspaceProbe {
  /** 当前 operator 的工作区账本(name + Server 上的真实路径)。 */
  listWorkspaces(): Promise<Array<{ name: string; path: string }>>;
  /** 工作区内一个非空相对路径的类型；不存在时抛错。 */
  statRel(workspace: string, rel: string): Promise<{ type: 'file' | 'directory' }>;
}

const trimSlashes = (value: string) => value.replace(/\/+$/, '');

/**
 * 把 Server 上的绝对路径反解成 `awb://<ws>[/rel]`。
 *
 * 必须按**最长**前缀匹配，且前缀后面只接受 `/` 或字符串结束:工作区名互为前缀是
 * 真实存在的(`epm-platform` 与 `epm-platform-2` 同时存在过)，顺序匹配会把
 * `…/workspaces/epm-platform-2/x` 判成工作区 `epm-platform` + rel `-2/x`。
 */
function reverseMapServerPath(
  absPath: string,
  workspaces: Array<{ name: string; path: string }>,
): { workspace: string; rel: string } | null {
  const target = trimSlashes(absPath.replace(/\\/g, '/'));
  let best: { workspace: string; rel: string; prefixLength: number } | null = null;
  for (const ws of workspaces) {
    const root = trimSlashes((ws.path || '').replace(/\\/g, '/'));
    if (!root) continue;
    let rel: string | null = null;
    if (target === root) rel = '';
    else if (target.startsWith(`${root}/`)) rel = target.slice(root.length + 1);
    if (rel === null) continue;
    if (!best || root.length > best.prefixLength) {
      best = { workspace: ws.name, rel, prefixLength: root.length };
    }
  }
  return best ? { workspace: best.workspace, rel: best.rel } : null;
}

/**
 * 校验并规范化 AWB / SSH 会话的 working_dir 覆盖。
 *
 * 收三种拼写:`awb://<ws>[/rel]`(规范形态)、`ssh://<host>/<abs>`(换算成该项目的
 * scratch 工作区)、Server 上的绝对路径(按工作区账本反解)。通过时统一返回
 * `awb://<ws>[/rel]` —— 调用方必须使用它，不要再用原始输入。
 */
export async function validateAwbHandoffWorkingDir(
  rawDir: string,
  probe: AwbWorkspaceProbe,
): Promise<AwbHandoffWorkingDirValidation> {
  const trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
  if (trimmed.length === 0) {
    return { ok: false, message: 'working_dir 不能为空' };
  }

  let workspaces: Array<{ name: string; path: string }>;
  try {
    workspaces = await probe.listWorkspaces();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `无法读取 Kwork Server 的工作区列表:${detail}` };
  }

  let workspace: string;
  let rel: string;
  const normalized = trimmed.startsWith('awb://') ? trimmed : awbServerWorkdir(trimmed);
  if (normalized) {
    // awb:// 原样解析;ssh://host/dir 已被 awbServerWorkdir 换算成 awb://ssh-<slug>。
    ({ workspace, rel } = parseAwbWorkdirParts(normalized));
  } else if (trimmed.startsWith('/')) {
    const mapped = reverseMapServerPath(trimmed, workspaces);
    if (!mapped) {
      return {
        ok: false,
        message: `working_dir 不在任何 Kwork 工作区内:${trimmed}(工作区根形如 ${
          workspaces[0]?.path ?? '<personal-root>/workspaces/<name>'
        })`,
      };
    }
    ({ workspace, rel } = mapped);
  } else {
    return {
      ok: false,
      message: `working_dir 必须是 awb://<工作区>[/子目录]、ssh://<主机>/<绝对路径> 或 Server 上的绝对路径:${trimmed}`,
    };
  }

  if (!workspaces.some((ws) => ws.name === workspace)) {
    const names = workspaces.map((ws) => ws.name).join('、');
    return {
      ok: false,
      message: `working_dir 指向的工作区不存在:${workspace}(现有:${names || '无'})`,
    };
  }

  if (rel) {
    let stat: { type: 'file' | 'directory' };
    try {
      stat = await probe.statRel(workspace, rel);
    } catch {
      return { ok: false, message: `working_dir 不存在或不可访问:awb://${workspace}/${rel}` };
    }
    if (stat.type !== 'directory') {
      return { ok: false, message: `working_dir 不是目录:awb://${workspace}/${rel}` };
    }
  }

  return { ok: true, dir: rel ? `awb://${workspace}/${rel}` : `awb://${workspace}` };
}
