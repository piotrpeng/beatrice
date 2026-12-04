// Modified by the Kwork project.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import type { LiziMcpSessionContext } from '../types.js';

async function connect(server: ReturnType<typeof createXdtHelperMcpServer>): Promise<Client> {
  const client = new Client({ name: 'question-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

describe('claude-code async question MCP', () => {
  it.each(['awb', 'ssh-host'])(
    'discovers and calls the tool with request-time identity and a pending-only receipt (%s)',
    async (remoteHostId) => {
      let context: LiziMcpSessionContext | undefined = {
        agentKind: 'claude-code', workingDir: '/repo', sessionId: 'task-1', sessionInstanceId: 'instance-1',
        mcpCallerKind: 'root', mcpCallerAttested: true, remoteHostId,
      };
      const ask = vi.fn(() => 'question-1');
      const server = createXdtHelperMcpServer({ askUserQuestionAsync: ask }, {
        agentKind: 'claude-code', workingDir: '', getSessionContext: () => context,
      });
      const client = await connect(server);
      const parse = (result: unknown) =>
        JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
      const call = (args: Record<string, unknown>) =>
        client.callTool({ name: 'ask_user_question_async', arguments: args });
      const questions = [{ question: 'Which scope?', options: [{ label: 'Personal' }, { label: 'Both' }] }];
      try {
        const prefix = await client.listTools();
        expect(prefix.tools.some((tool) => tool.name === 'ask_user_question_async')).toBe(true);
        const bypass = await client.callTool({
          name: 'call_tool', arguments: { name: 'ask_user_question_async', args: { questions } },
        });
        expect(bypass.isError).toBe(true);
        expect(parse(await call({ questions }))).toEqual({ ok: true, request_id: 'question-1', status: 'pending' });
        expect(ask).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'task-1', remoteHostId }), questions);
        context = { ...context!, sessionId: 'task-2', sessionInstanceId: 'instance-2' };
        await call({ questions });
        expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'task-2' }), questions);
        context = undefined;
        expect(parse(await call({ questions })).errorCode).toBe('NO_SESSION_CONTEXT');
        expect(ask).toHaveBeenCalledTimes(2);
        for (const [mcpCallerKind, mcpCallerAttested] of [
          ['descendant', true], ['unknown', true], [undefined, true],
          ['root', false], ['root', undefined], [undefined, undefined],
        ] as const) {
          context = { agentKind: 'claude-code', workingDir: '/repo', sessionId: 'task-2',
            sessionInstanceId: 'instance-2', mcpCallerKind, mcpCallerAttested };
          expect(parse(await call({ questions })).errorCode).toBe('ROOT_REQUIRED');
          expect(ask).toHaveBeenCalledTimes(2);
        }
        // Tool arguments cannot supply the missing host provenance.
        expect((await call({ questions, mcpCallerKind: 'root', mcpCallerAttested: true })).isError).toBe(true);
        context = { ...context!, mcpCallerKind: 'root', mcpCallerAttested: true };
        expect((await call({ questions: [...questions, ...questions] })).isError).toBe(true);
        expect((await call({ questions, sessionId: 'spoofed' })).isError).toBe(true);
        expect(ask).toHaveBeenCalledTimes(2);
        ask.mockImplementationOnce(() => { throw new Error('stale instance'); });
        expect(parse(await call({ questions })).errorCode).toBe('QUESTION_UNAVAILABLE');
        expect(await client.listTools()).toEqual(prefix);
      } finally { await client.close(); await server.close(); }
    },
  );
});

it('does not expose the async question tool to Codex', async () => {
  const ask = vi.fn(() => 'question');
  const context: LiziMcpSessionContext = {
    agentKind: 'codex', workingDir: '/repo', sessionId: 'task', sessionInstanceId: 'instance',
    mcpCallerKind: 'root', mcpCallerAttested: true,
  };
  const server = createXdtHelperMcpServer({ askUserQuestionAsync: ask }, {
    agentKind: 'codex', workingDir: '', getSessionContext: () => context,
  });
  const client = await connect(server);
  try {
    expect((await client.listTools()).tools.some((t) => t.name === 'ask_user_question_async')).toBe(false);
    const result = await client.callTool({ name: 'ask_user_question_async', arguments: { questions: [{ question: 'Q?' }] } });
    expect(result.isError).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  } finally { await client.close(); await server.close(); }
});
