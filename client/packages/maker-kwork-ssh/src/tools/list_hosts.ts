/**
 * tools/list_hosts.ts — ssh_list_hosts tool.
 */

import { z } from 'zod';

import { hostBrief, okPayload, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';

export function registerListHostsTool(registry: ToolRegistry, ctx: ToolContext): void {
  registry.register({
    name: 'ssh_list_hosts',
    category: 'ssh',
    description:
      (ctx.teamRun ? '列出本次运行获准连接的项目 SSH 主机' : '列出当前用户已配置的所有 SSH 主机') +
      '（id、host、端口和用户）。需要连接时，先用本工具确认目标主机可用。',
    inputShape: {},
    handler: async () => {
      const hosts = ctx.hosts().map(hostBrief);
      return okPayload({
        hosts,
        ...(hosts.length === 0
          ? { hint: ctx.teamRun
            ? '本次运行没有可用的项目 SSH 主机，请确认项目关联的机器和数字员工的 SSH 工具开关。'
            : '当前没有配置任何 SSH 主机。请告知用户到「设置 → 远程主机」添加。' }
          : {}),
      });
    },
  });
}
