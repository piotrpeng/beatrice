/**
 * AWB 前置检查的 shell 语法检查:语法错误的退出码恰好也是 2,不预检会被当成
 * 「跳过本轮」。检查经 Server workspace_exec_syntax(只解析不执行)完成。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
vi.mock('../../awb/ipc.js', () => ({
  getAwbHttpClientOrNull: () => ({ rpc }),
}));

import { assertPreRunHookCommandSyntax, executePreRunHook } from '../pre-run-hook';

const payload = {
  event: 'schedule-pre-run' as const,
  scheduleId: 's1',
  scheduleName: 'acc',
  runId: 'r1',
  firedAt: 1,
};

function serverReplies(syntax: unknown, exec: unknown = { exitCode: 2, stdout: '', stderr: '' }) {
  rpc.mockImplementation(async (...args: unknown[]) => {
    const method = args[0];
    if (method === 'workspace_exec_syntax') {
      if (syntax instanceof Error) throw syntax;
      return syntax;
    }
    if (method === 'workspace_exec') return exec;
    throw new Error(`unexpected ${JSON.stringify(args)}`);
  });
}

beforeEach(() => {
  rpc.mockReset();
});

describe('executePreRunHook on awb:// workspaces', () => {
  it('语法错误 → 阻止本轮并带出 shell 报错,不再真跑命令', async () => {
    serverReplies({ exitCode: 2, stderr: 'sh: 1: Syntax error: Unterminated quoted string\n' });
    const result = await executePreRunHook({
      command: 'echo "oops',
      cwd: 'awb://acc-ws/sub',
      stdinPayload: payload,
    });
    expect(result.status).toBe('failed');
    expect(result.decision).toBe('block');
    expect(result.error).toContain('Unterminated quoted string');
    expect(rpc).toHaveBeenCalledWith('workspace_exec_syntax', {
      workspace: 'acc-ws',
      cmd: 'echo "oops',
      cwd: 'sub',
    });
    expect(rpc).not.toHaveBeenCalledWith('workspace_exec', expect.anything());
  });

  it('语法正确 → 照常执行,exit 2 仍是跳过', async () => {
    serverReplies({ exitCode: 0, stderr: '' });
    const result = await executePreRunHook({ command: 'exit 2', cwd: 'awb://acc-ws', stdinPayload: payload });
    expect(result.status).toBe('skipped');
    expect(rpc).toHaveBeenCalledWith('workspace_exec', expect.objectContaining({ cmd: 'exit 2' }));
  });

  it('旧 Server 没有语法检查方法 → 不下结论,照常执行', async () => {
    serverReplies(new Error('unknown method: workspace_exec_syntax'), { exitCode: 0, stdout: '', stderr: '' });
    const result = await executePreRunHook({ command: 'true', cwd: 'awb://acc-ws', stdinPayload: payload });
    expect(result.status).toBe('passed');
  });
});

describe('assertPreRunHookCommandSyntax(保存任务时)', () => {
  it('awb:// 工作区里语法错误 → 拒绝保存', async () => {
    serverReplies({ exitCode: 2, stderr: 'bash: -c: line 1: syntax error: unexpected end of file' });
    await expect(assertPreRunHookCommandSyntax('if true; then echo x', 'awb://acc-ws')).rejects.toThrow(
      'shell syntax error in command: bash: -c: line 1: syntax error',
    );
  });

  it('语法正确 / 检查失败 → 放行', async () => {
    serverReplies({ exitCode: 0 });
    await expect(assertPreRunHookCommandSyntax('true', 'awb://acc-ws')).resolves.toBeUndefined();
    serverReplies({ exitCode: -1, spawnError: 'workspace path missing' });
    await expect(assertPreRunHookCommandSyntax('true', 'awb://acc-ws')).resolves.toBeUndefined();
  });

  it('非 awb:// 工作区不经 Server', async () => {
    await assertPreRunHookCommandSyntax('echo "oops', 'ssh://web-1/srv/app');
    await assertPreRunHookCommandSyntax('echo "oops', undefined);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('桌面表单与 MCP 两个保存入口都先做语法检查', () => {
    for (const file of ['../../maker-ipc/schedule.ts', '../../mcp-integrations/mcp-providers.ts']) {
      const src = readFileSync(resolve(__dirname, file), 'utf8');
      expect(src).toMatch(/await assertPreRunHookCommandSyntax\((input\.)?command, (input\.)?workingDir\);/);
    }
  });
});
