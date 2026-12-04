/**
 * forward.ts — 把 submit_feedback 的入参交给本节点的 cc-mgr daemon。
 *
 * 这是整个 bundle 唯一的逻辑:连 unix socket → hello → issue/submit → 拿结果。
 * 不做脱敏、不组装正文、不碰 GitLab —— 那些全在桌面侧,daemon 只是中转。
 *
 * 每次调用起一条独立连接:submit_feedback 是低频操作(一次会话通常 0~1 次),
 * 常驻连接换来的那点开销省不下什么, 却要自己处理重连与半死连接。
 */

import net from 'node:net';

import {
  METHODS,
  RpcClient,
  type IssueSubmitParams,
  type IssueSubmitResult,
} from '@cindy/maker-cc-manager';

/**
 * bundle → daemon 的等待上限。必须比 daemon → desktop 的转发超时(9.5min)更长,
 * 否则 daemon 那边还在等用户填确认卡, 这边先断, 用户确认了也没人接。
 * 仍需短于 SDK 的 MCP 工具 deadline(10min), 让模型拿到结构化错误而不是通用超时。
 */
const FORWARD_TIMEOUT_MS = 585_000;
/** 连 unix socket 本身应当是毫秒级;连不上说明 daemon 没了,不要干等。 */
const CONNECT_TIMEOUT_MS = 5_000;

function connect(sockPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`cc-mgr socket connect timeout (${CONNECT_TIMEOUT_MS}ms)`));
    }, CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export interface ForwardDeps {
  sockPath: string;
  sessionId: string;
}

export async function forwardSubmitFeedback(
  deps: ForwardDeps,
  draft: { title: string; body: string; type: 'bug' | 'feature'; includeRelatedLogs: boolean },
): Promise<IssueSubmitResult> {
  let socket: net.Socket;
  try {
    socket = await connect(deps.sockPath);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: `连接 cc-mgr 失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const client = new RpcClient(socket, { clientId: 'kwork_issue' });
  try {
    await client.hello({ timeoutMs: CONNECT_TIMEOUT_MS });
    return await client.request<IssueSubmitResult>(
      METHODS.ISSUE_SUBMIT,
      {
        sessionId: deps.sessionId,
        title: draft.title,
        body: draft.body,
        type: draft.type,
        includeRelatedLogs: draft.includeRelatedLogs,
      } satisfies IssueSubmitParams,
      { timeoutMs: FORWARD_TIMEOUT_MS },
    );
  } catch (err) {
    return {
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    client.dispose();
    socket.destroy();
  }
}
