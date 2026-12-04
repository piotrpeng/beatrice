/**
 * tools/resolve.ts — resolve a user's "which host" phrase to a configured
 * HostEntry. Mirrors cindy_ssh: id (alias) exact match first, then unique
 * hostname match; never allow un-configured hosts.
 */

import type { HostEntry } from '../hoststore.js';
import type { SshSessionTarget } from '../target.js';
import { errorPayload, hostBrief } from './_shared.js';
import type { ToolResult } from './_shared.js';

export type ResolveHostResult =
  | { ok: true; entry: HostEntry }
  | { ok: false; result: ToolResult };

export function resolveHost(hosts: HostEntry[], nameOrIp: string): ResolveHostResult {
  const byId = hosts.find((h) => h.id === nameOrIp);
  if (byId) return { ok: true, entry: byId };

  const byHostname = hosts.filter((h) => h.host === nameOrIp);
  if (byHostname.length === 1) return { ok: true, entry: byHostname[0] };
  if (byHostname.length > 1) {
    return {
      ok: false,
      result: errorPayload(
        'AMBIGUOUS_HOST',
        `host "${nameOrIp}" 命中多台已配置主机，请改用唯一的 id（candidates 里的 id 字段）指定。`,
        { candidates: byHostname.map(hostBrief) },
      ),
    };
  }

  return {
    ok: false,
    result: errorPayload(
      'HOST_NOT_FOUND',
      `"${nameOrIp}" 不在已配置的 SSH 主机里。请告知用户到「设置 → 远程主机」添加该主机，不要退回手拼 ssh 命令。`,
      { configuredHosts: hosts.map(hostBrief) },
    ),
  };
}

/**
 * Resolve the host for a call, falling back to the session's bound target.
 *
 * An explicit `host` argument always wins — binding a session to a machine
 * sets a default, it does not lock the session to it.
 */
export function resolveHostOrTarget(
  hosts: HostEntry[],
  nameOrIp: string | undefined,
  target: SshSessionTarget | null,
): ResolveHostResult {
  const explicit = String(nameOrIp ?? '').trim();
  const name = explicit || target?.host;
  if (name) return resolveHost(hosts, name);
  return {
    ok: false,
    result: errorPayload(
      'HOST_NOT_FOUND',
      '没有指定 host，这个会话也没有绑定默认 SSH 目标。' +
        '请传 host（可用 ssh_list_hosts 查看已配置的主机），' +
        '或让用户在输入框旁的 SSH 目标里选一台机器。',
      { configuredHosts: hosts.map(hostBrief) },
    ),
  };
}
