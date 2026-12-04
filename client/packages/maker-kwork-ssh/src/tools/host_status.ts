/**
 * tools/host_status.ts — ssh_host_status tool: test connectivity to a
 * configured host (open an ssh2 connection and close it).
 */

import { z } from 'zod';

import { resolveHostOrTarget } from './resolve.js';
import { mapSshError, okPayload, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { SshDiagError, execOnRemote } from '../ssh2/connect.js';

export function registerHostStatusTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home } = ctx;
  registry.register({
    name: 'ssh_host_status',
    category: 'ssh',
    description:
      '测试到某台已配置主机的 SSH 连通性与认证（连接并立即断开）。返回 ok/失败原因。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .optional()
        .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。'),
    },
    handler: async ({ host }) => {
      const hosts = ctx.hosts();
      const resolved = resolveHostOrTarget(hosts, host as string | undefined, ctx.target());
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      try {
        await execOnRemote({ host: entry, home, command: 'true', label: 'host-status' });
        return okPayload({
          host: entry.id,
          ok: true,
          hostname: entry.host,
          port: entry.port,
          user: entry.user,
        });
      } catch (err) {
        if (err instanceof SshDiagError) {
          return mapSshError(err);
        }
        return mapSshError(err);
      }
    },
  });
}
