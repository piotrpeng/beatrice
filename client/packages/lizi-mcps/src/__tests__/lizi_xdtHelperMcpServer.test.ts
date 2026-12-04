// Modified by the Kwork project.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";

import { createXdtHelperMcpServer } from "../lizi_xdtHelperMcpServer.js";

const TARGET_SESSION_ID = "11111111-1111-4111-8111-111111111111";

function parsePayload(result: unknown): Record<string, unknown> {
  const content = (
    result as { content?: Array<{ type: string; text?: string }> }
  ).content;
  const first = content?.[0];
  if (!first || first.type !== "text" || !first.text) {
    throw new Error("tool result has no text content");
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("kwork_helper MCP server", () => {
  it("dispatches a discovered send_to_session call without dropping nested arguments", async () => {
    const sendToSession = vi.fn(async () => ({
      ok: true as const,
      targetSessionId: TARGET_SESSION_ID,
      agentKind: "codex" as const,
      wakeKind: "resumed" as const,
      targetTitle: "Issue follow-up",
      targetLastUserSendAt: null,
    }));
    const server = createXdtHelperMcpServer(
      { sendToSession },
      {
        agentKind: "codex",
        workingDir: "/repo",
        sessionId: "dispatcher-session",
      },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "cindy-helper-transport-test",
      version: "0.0.0",
    });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const topLevelTools = await client.listTools();
      expect(topLevelTools.tools.map((tool) => tool.name).sort()).toEqual([
        "call_tool",
        "list_tools",
      ]);

      const discovered = parsePayload(
        await client.callTool({
          name: "list_tools",
          arguments: { category: "handoff" },
        }),
      );
      expect(discovered).toMatchObject({
        ok: true,
        category: "handoff",
      });
      const discoveredTools = discovered.tools as Array<{ name: string }>;
      expect(discoveredTools.map((tool) => tool.name)).toContain(
        "send_to_session",
      );

      const result = await client.callTool({
        name: "call_tool",
        arguments: {
          name: "send_to_session",
          args: {
            target_session_id: TARGET_SESSION_ID,
            message: "Continue the existing task",
          },
        },
      });

      expect(result.isError).not.toBe(true);
      expect(parsePayload(result)).toMatchObject({
        ok: true,
        target_session_id: TARGET_SESSION_ID,
        wake_kind: "resumed",
      });
      expect(sendToSession).toHaveBeenCalledOnce();
      expect(sendToSession).toHaveBeenCalledWith({
        targetSessionId: TARGET_SESSION_ID,
        message: "Continue the existing task",
        dispatcherSessionId: "dispatcher-session",
        title: undefined,
        useWorktree: undefined,
        workingDir: undefined,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("discovers and calls the arbitrary session queue tool through the entry tools", async () => {
    const listSessionQueue = vi.fn(async () => ({
      ok: true as const,
      messages: [],
    }));
    const server = createXdtHelperMcpServer(
      {
        sessionQueue: {
          listSessionQueue,
          listSessionQueuedCounts: vi.fn(async () => ({ ok: true as const, counts: {} })),
        },
      },
      {
        agentKind: "codex",
        workingDir: "/repo",
        sessionId: "dispatcher-session",
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "cindy-helper-queue-test",
      version: "0.0.0",
    });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const discovered = parsePayload(
        await client.callTool({
          name: "list_tools",
          arguments: { category: "history" },
        }),
      );
      expect((discovered.tools as Array<{ name: string }>).map((tool) => tool.name)).toContain(
        "list_session_queue",
      );

      const result = await client.callTool({
        name: "call_tool",
        arguments: {
          name: "list_session_queue",
          args: { session_id: "session-1" },
        },
      });

      expect(parsePayload(result)).toMatchObject({
        ok: true,
        session_id: "session-1",
        queued_count: 0,
        queue: [],
      });
      expect(listSessionQueue).toHaveBeenCalledWith("session-1");
    } finally {
      await client.close();
      await server.close();
    }
  });

  // control / handoff 类工具动的是桌面本地 sessions 表与 live session,与会话
  // 跑在哪台机器无关 —— AWB / SSH 会话必须和本机会话拿到同一套工具面。
  // SSH 项目(`ssh://host/dir`)同样是 AWB 项目, 必须一起覆盖。
  it.each([
    ["AWB 项目", "awb://default"],
    ["SSH 项目", "ssh://web-1/srv/app"],
  ])("%s 暴露完整工具面(含 control / handoff)", async (_label, workingDir) => {
    const server = createXdtHelperMcpServer(
      {
        // 写类回调全给齐, 证明「不注册」是会话性质决定的, 不是 deps 缺失。
        sendToSession: vi.fn(),
        setCurrentSessionTitle: vi.fn(),
        renameSessions: vi.fn(),
        setSessionsStatus: vi.fn(),
        sessionControl: {
          updateQueuedMessage: vi.fn(),
          cancelQueuedMessage: vi.fn(),
          steerSession: vi.fn(),
          stopSessionTurn: vi.fn(),
          getSessionRuntime: vi.fn(),
        } as never,
        sessionQueue: {
          listSessionQueue: vi.fn(async () => ({ ok: true as const, messages: [] })),
          listSessionQueuedCounts: vi.fn(async () => ({ ok: true as const, counts: {} })),
        },
      },
      {
        agentKind: "claude-code",
        workingDir,
        sessionId: "awb-session",
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cindy-helper-awb-test", version: "0.0.0" });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const overview = parsePayload(
        await client.callTool({ name: "list_tools", arguments: {} }),
      );
      const categories = (overview.categories as Array<{ name: string }>)
        .map((c) => c.name)
        .sort();
      expect(categories).toEqual(["kwork", "control", "handoff", "history"]);

      for (const category of ["control", "handoff"]) {
        const discovered = parsePayload(
          await client.callTool({ name: "list_tools", arguments: { category } }),
        );
        expect((discovered.tools as unknown[]).length).toBeGreaterThan(0);
      }

      // 只读工具照常可用。
      const payload = parsePayload(
        await client.callTool({
          name: "call_tool",
          arguments: { name: "get_current_session_id", args: {} },
        }),
      );
      expect(payload.ok).toBe(true);

      // 写工具真正注册了:参数校验生效(而不是 UNKNOWN_TOOL)。
      const invalid = parsePayload(
        await client.callTool({
          name: "call_tool",
          arguments: { name: "send_to_session", args: {} },
        }),
      );
      expect(invalid).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("discovers the complete session control surface through the control category", async () => {
    const server = createXdtHelperMcpServer(
      {
        sessionControl: {
          updateQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
            ok: true as const,
            queuedMessageId,
          })),
          cancelQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
            ok: true as const,
            queuedMessageId,
          })),
          steerQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
            ok: true as const,
            queuedMessageId,
            delivery: "steered" as const,
          })),
          moveQueuedMessage: vi.fn(async ({ queuedMessageId, position }) => ({
            ok: true as const,
            queuedMessageId,
            position,
          })),
          steerSession: vi.fn(async () => ({
            ok: true as const,
            queuedMessageId: "steer-1",
          })),
          stopSessionTurn: vi.fn(async () => ({
            ok: true as const,
            status: "requested" as const,
            turnGeneration: 4,
          })),
          getSessionRuntime: vi.fn(async () => ({
            ok: true as const,
            runtime: {
              sessionId: "target",
              phase: "idle" as const,
              recordStatus: "active" as const,
              attention: false,
              workflow: null,
              source: "persisted" as const,
              turnGeneration: null,
              startedAtMs: null,
              lastActivityAtMs: null,
              currentActionSummary: null,
              gracefulStopState: "none" as const,
            },
          })),
        },
      },
      {
        agentKind: "codex",
        workingDir: "/repo",
        sessionId: "dispatcher-session",
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "cindy-helper-control-test",
      version: "0.0.0",
    });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const discovered = parsePayload(
        await client.callTool({
          name: "list_tools",
          arguments: { category: "control" },
        }),
      );
      const names = (discovered.tools as Array<{ name: string }>).map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining([
        "update_session_queued_message",
        "cancel_session_queued_message",
        "steer_session_queued_message",
        "move_session_queued_message",
        "steer_session",
        "stop_session_turn",
        "get_session_runtime",
      ]));
    } finally {
      await client.close();
      await server.close();
    }
  });
  it.each([
    ["awb://acc-workspace/src", "codex" as const],
    ["ssh://acc-host/srv/app", "claude-code" as const],
  ])("registers the task tag tools for Server-backed session %s and tags the current task", async (workingDir, agentKind) => {
    const sessionTags = vi.fn(async () => ({ tags: [], sessions: [] }));
    const server = createXdtHelperMcpServer(
      { sessionTags },
      { agentKind, workingDir, sessionId: "acc-current" },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "task-tags-test", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const control = parsePayload(
        await client.callTool({ name: "list_tools", arguments: { category: "control" } }),
      );
      expect((control.tools as Array<{ name: string }>).map((tool) => tool.name)).toContain(
        "add_task_tags",
      );
      const history = parsePayload(
        await client.callTool({ name: "list_tools", arguments: { category: "history" } }),
      );
      expect((history.tools as Array<{ name: string }>).map((tool) => tool.name)).toContain(
        "list_task_tags",
      );
      const result = await client.callTool({
        name: "call_tool",
        arguments: { name: "add_task_tags", args: { tag_ids: ["acc-tag-id"] } },
      });
      expect(result.isError).not.toBe(true);
      expect(sessionTags).toHaveBeenCalledWith({
        action: "attach",
        tagIds: ["acc-tag-id"],
        sessionIds: ["acc-current"],
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

it.each(['claude-code', 'codex'] as const)('discovers and queries personal usage history for %s', async (agentKind) => {
  const usageHistory = vi.fn(async () => ({ daily_by_engine_model: [], errors: [{ node_id: 'old', code: 'history_unavailable' }] }));
  const usageTaskRanking = vi.fn(async () => ({ tasks: [], errors: [] }));
  const server = createXdtHelperMcpServer({ usageHistory, usageTaskRanking }, {
    agentKind, workingDir: 'ssh://host/project', sessionId: 'personal-session',
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'usage-test', version: '1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const discovered = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'kwork' } }));
    expect(discovered.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'get_usage_history' }),
      expect.objectContaining({ name: 'get_usage_task_ranking' }),
    ]));
    const result = parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'get_usage_history', args: { days: 280 } } }));
    expect(usageHistory).toHaveBeenCalledWith(280);
    expect(result).toMatchObject({ ok: true, data: { errors: [{ node_id: 'old' }] } });
    const bad = await client.callTool({ name: 'call_tool', arguments: { name: 'get_usage_history', args: { days: 281 } } });
    expect(parsePayload(bad).ok).toBe(false);
    expect(usageHistory).toHaveBeenCalledTimes(1);
    const ranking = parsePayload(await client.callTool({ name: 'call_tool', arguments: {
      name: 'get_usage_task_ranking', args: { start_date: '2026-11-01', end_date: '2026-11-17' },
    } }));
    expect(ranking).toMatchObject({ ok: true, data: { tasks: [] } });
    expect(usageTaskRanking).toHaveBeenCalledWith('2026-11-01', '2026-11-17');
  } finally {
    await client.close();
    await server.close();
  }
});
