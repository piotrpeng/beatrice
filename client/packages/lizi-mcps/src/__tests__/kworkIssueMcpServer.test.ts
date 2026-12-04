/**
 * kwork_issue server 单测 —— submit_feedback 的工具契约、schema 边界与 payload 整形
 * (host 回调 mock 掉)。
 *
 * 这个 server 是 `/issue` 在本机 / SSH 会话里的实现;AWB 会话由节点侧同名 stdio
 * bundle 承接。两边工具全名与描述必须逐字一致(共享 submit_feedback_contract),
 * 所以这里同时把「描述里那几条硬约束还在不在」钉住 —— 描述是模型行为的唯一约束,
 * 掉了哪条都会让同一个 /issue 在两种会话里表现不同。
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import {
  createKworkIssueMcpServer,
  type SubmitFeedbackHostResult,
} from '../kwork_issueMcpServer.js';

const VALID_ARGS = {
  title: '自动化任务列表的显示筛选切换后未被记住',
  body: '## 现象\n切到全部后再切回来,仍然只显示活跃任务。\n\n## 期望行为\n记住上次的显示选择。',
  type: 'bug',
};

async function connect(opts?: {
  sessionId?: string | undefined;
  agentKind?: 'claude-code' | 'codex' | 'pi';
  result?: SubmitFeedbackHostResult;
}) {
  const sessionId = 'sessionId' in (opts ?? {}) ? opts?.sessionId : 'sess-1';
  const submit = vi.fn(
    async (): Promise<SubmitFeedbackHostResult> =>
      opts?.result ?? {
        ok: true,
        issueNumber: 76,
        issueUrl: 'https://gitlab.example.com/group/repo/-/issues/76',
        finalTitle: VALID_ARGS.title,
        editedByUser: false,
        privacyRedacted: false,
      },
  );
  const server = createKworkIssueMcpServer({
    getSessionContext: () => ({
      sessionId,
      agentKind: opts?.agentKind ?? 'claude-code',
      workingDir: '/tmp/wd',
    }),
    submit,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'kwork-issue-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, submit };
}

function parse(result: unknown): Record<string, unknown> {
  const [block] = (result as { content: Array<{ type: string; text?: string }> }).content;
  if (!block || block.type !== 'text' || !block.text) {
    throw new Error('Expected first MCP content block to be text');
  }
  return JSON.parse(block.text) as Record<string, unknown>;
}

describe('kwork_issue MCP server', () => {
  it('submit_feedback 是顶层工具, 不套 list_tools / call_tool 外壳', async () => {
    // 与节点侧 bundle 同形是硬要求: mcp__kwork_issue__submit_feedback 这个全名
    // 要在任何会话里都成立, 否则权限规则与提示词得按会话类型分叉。
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(['submit_feedback']);
  });

  it('描述保留最小公开原则与"先澄清"约束, 且不绑定特定 agent 的提问工具', async () => {
    const { client } = await connect();
    const [tool] = (await client.listTools()).tools;
    expect(tool?.description).toContain('Bug 和功能建议都遵循最小公开原则');
    expect(tool?.description).toContain('不要逐字复制用户消息');
    expect(tool?.description).toContain('不能识别所有语义隐私');
    expect(tool?.description).toContain('只针对缺失或含糊的信息提问');
    expect(tool?.description).not.toContain('AskUserQuestion');
  });

  it('schema 边界: 缺参数 / 过短 / 过长 / type 非法都被挡下, host 不被调', async () => {
    const { client, submit } = await connect();
    const badArgs = [
      {},
      { ...VALID_ARGS, title: '短标题' },
      { ...VALID_ARGS, body: '太短' },
      { ...VALID_ARGS, type: 'question' },
      { ...VALID_ARGS, title: 'x'.repeat(121) },
      { ...VALID_ARGS, body: 'x'.repeat(4001) },
    ];
    for (const args of badArgs) {
      // 顶层工具的 schema 由 MCP SDK 校验, 违规回 isError 结果(不抛)。
      const res = await client.callTool({ name: 'submit_feedback', arguments: args });
      expect(res.isError, `应挡下: ${JSON.stringify(args).slice(0, 60)}`).toBe(true);
    }
    expect(submit).not.toHaveBeenCalled();
  });

  it('无 sessionId → NO_SESSION_CONTEXT, host 不被调', async () => {
    const { client, submit } = await connect({ sessionId: undefined });
    const res = await client.callTool({ name: 'submit_feedback', arguments: VALID_ARGS });
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'NO_SESSION_CONTEXT' });
    expect(submit).not.toHaveBeenCalled();
  });

  it('非 Claude Code harness → UNSUPPORTED_HARNESS, host 不被调', async () => {
    const { client, submit } = await connect({ agentKind: 'codex' });
    const res = await client.callTool({ name: 'submit_feedback', arguments: VALID_ARGS });
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_HARNESS' });
    expect(submit).not.toHaveBeenCalled();
  });

  it('ok 路径: host 收到 trim 后的参数, payload 透传 issue 信息', async () => {
    const { client, submit } = await connect();
    const res = await client.callTool({
      name: 'submit_feedback',
      arguments: { ...VALID_ARGS, title: `  ${VALID_ARGS.title}  ` },
    });
    expect(submit).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      agentKind: 'claude-code',
      workingDir: '/tmp/wd',
      title: VALID_ARGS.title,
      body: VALID_ARGS.body,
      type: 'bug',
      includeRelatedLogs: false,
    });
    expect(parse(res)).toEqual({
      ok: true,
      issue_number: 76,
      issue_url: 'https://gitlab.example.com/group/repo/-/issues/76',
      final_title: VALID_ARGS.title,
      edited_by_user: false,
      privacy_redacted: false,
    });
  });

  it('用户同意后透传 include_related_logs', async () => {
    const { client, submit } = await connect();
    await client.callTool({
      name: 'submit_feedback',
      arguments: { ...VALID_ARGS, include_related_logs: true },
    });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ includeRelatedLogs: true }));
  });

  it('host 错误码原样透传给模型', async () => {
    for (const errorCode of ['USER_CANCELLED', 'CONFIRM_TIMEOUT', 'NETWORK_ERROR'] as const) {
      const { client } = await connect({
        result: { ok: false, errorCode, message: `msg:${errorCode}` },
      });
      const res = await client.callTool({ name: 'submit_feedback', arguments: VALID_ARGS });
      expect(parse(res)).toMatchObject({ ok: false, errorCode });
    }
  });
});
