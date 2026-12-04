/**
 * mcp.ts — kwork_issue 的 MCP server(AWB 执行节点版)。
 *
 * 只暴露 submit_feedback 一个工具, 且它不在本进程里做任何事:入参转发给
 * cc-mgr daemon, daemon 再 reverse-RPC 桌面弹确认卡。工具描述、字段说明与
 * 长度限制都来自 @cindy/mcps 的共享契约, 与本机会话逐字一致。
 *
 * 返回 payload 也复用 xdt-helper 的 ok/err 形状 —— 模型在两种会话里拿到的
 * 结果 schema 必须相同, 否则同一段错误处理指引会失效。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  SUBMIT_FEEDBACK_BODY_DOC,
  SUBMIT_FEEDBACK_BODY_MAX,
  SUBMIT_FEEDBACK_BODY_MIN,
  SUBMIT_FEEDBACK_DESCRIPTION,
  SUBMIT_FEEDBACK_INCLUDE_RELATED_LOGS_DOC,
  SUBMIT_FEEDBACK_TITLE_DOC,
  SUBMIT_FEEDBACK_TITLE_MAX,
  SUBMIT_FEEDBACK_TITLE_MIN,
  SUBMIT_FEEDBACK_TOOL_NAME,
  SUBMIT_FEEDBACK_TYPE_DOC,
} from '@cindy/mcps/submit-feedback-contract';
import { errorPayload, okPayload } from '@cindy/mcps/xdt-helper-payload';

import { forwardSubmitFeedback } from './forward.js';

export const HELPER_BUNDLE_VERSION = '0.0.1';

export interface KworkHelperMcpDeps {
  /** cc-mgr daemon 的 unix socket 绝对路径(由 daemon 注入 env)。 */
  sockPath: string;
  /** 本会话 id(由 daemon 注入 env),转发时告诉 daemon 该找哪个桌面。 */
  sessionId: string;
}

export function createKworkHelperMcpServer(deps: KworkHelperMcpDeps): McpServer {
  const server = new McpServer({ name: 'kwork_issue', version: HELPER_BUNDLE_VERSION });

  server.registerTool(
    SUBMIT_FEEDBACK_TOOL_NAME,
    {
      description: SUBMIT_FEEDBACK_DESCRIPTION,
      inputSchema: {
        title: z
          .string()
          .min(SUBMIT_FEEDBACK_TITLE_MIN)
          .max(SUBMIT_FEEDBACK_TITLE_MAX)
          .describe(SUBMIT_FEEDBACK_TITLE_DOC),
        body: z
          .string()
          .min(SUBMIT_FEEDBACK_BODY_MIN)
          .max(SUBMIT_FEEDBACK_BODY_MAX)
          .describe(SUBMIT_FEEDBACK_BODY_DOC),
        type: z.enum(['bug', 'feature']).describe(SUBMIT_FEEDBACK_TYPE_DOC),
        include_related_logs: z
          .boolean()
          .optional()
          .describe(SUBMIT_FEEDBACK_INCLUDE_RELATED_LOGS_DOC),
      },
    },
    async ({ title, body, type, include_related_logs }) => {
      const result = await forwardSubmitFeedback(
        { sockPath: deps.sockPath, sessionId: deps.sessionId },
        {
          title: title.trim(),
          body: body.trim(),
          type,
          includeRelatedLogs: include_related_logs === true,
        },
      );
      if (!result.ok) {
        return errorPayload(result.errorCode, result.message);
      }
      return okPayload({
        issue_number: result.issueNumber,
        issue_url: result.issueUrl,
        final_title: result.finalTitle,
        edited_by_user: result.editedByUser,
        privacy_redacted: result.privacyRedacted === true,
      });
    },
  );

  return server;
}
