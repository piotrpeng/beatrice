/**
 * kwork_issueMcpServer.ts —— `/issue` 的 submit_feedback,独立成一个 server。
 * ---------------------------------------------------------------------------
 * 这个 server 只做一件事:把 agent 整理好的用户反馈提交为 Kwork 主仓的 GitLab
 * issue。它与 kwork_helper(会话自省 / 历史查询)完全隔离 —— 两者既不共享工具
 * 面,也不共享启停。
 *
 * **为什么必须独立**:submit_feedback 有两个消费方,且模型看到的工具全名必须逐字
 * 相同,否则同一个 `/issue` 在两种会话里会长成两个样子:
 *   1. 本机 / SSH 会话:本文件这个 in-process server;
 *   2. AWB 会话:跑在执行节点上的 stdio bundle(见 awb-cc.ts 的 kwork_issue
 *      注入)—— 它被调用后原样转发回 cc-mgr daemon,由桌面弹确认卡。
 * 两边都叫 `kwork_issue`、都把 submit_feedback 作为**顶层工具**暴露(不套
 * list_tools / call_tool 渐进式外壳),所以 `mcp__kwork_issue__submit_feedback`
 * 这个全名在任何会话里都成立,权限规则与提示词不必分叉。
 *
 * 流程上的确定性约束全部由 host 侧保证,本文件只承载 schema、描述与 payload 整形:
 *  - 工具被调用后 host 在 App 内弹系统确认卡片,用户可编辑/确认/取消,确认是通往
 *    提交的唯一路径(handler 在 main 进程挂起等待)。
 *  - agent 初稿进确认卡前做高置信度隐私脱敏;确认卡展示最终公开内容,用户编辑后
 *    的内容视为明确确认。
 *  - host 在确认前确定并展示真实提交身份;确认后失败也不会静默切换身份。
 *  - 环境信息(客户端版本 / 版本区域 / OS / Harness / 模型 ID / 界面语言)由 host
 *    自动附加,agent 无法也无需填写。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import { errorPayload, okPayload } from './xdt-helper/_payload.js';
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
} from './xdt-helper/submit_feedback_contract.js';

/** host 确认 + 提交成功后的返回。 */
export interface SubmitFeedbackHostOk {
  ok: true;
  issueNumber: number;
  issueUrl: string;
  /** 用户在确认卡片里最终确认的标题(可能与 agent 传入的不同)。 */
  finalTitle: string;
  /** 用户在确认卡片里改过 title/body/type 时为 true。 */
  editedByUser: boolean;
  /** agent 初稿进入确认卡前是否命中过常见敏感信息并被自动替换。 */
  privacyRedacted?: boolean;
}

export type SubmitFeedbackHostErrorCode =
  | 'USER_CANCELLED'
  | 'CONFIRM_TIMEOUT'
  | 'HOST_NOT_READY'
  | 'AUTH_NOT_READY'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR';

export interface SubmitFeedbackHostErr {
  ok: false;
  errorCode: SubmitFeedbackHostErrorCode;
  message: string;
}

export type SubmitFeedbackHostResult = SubmitFeedbackHostOk | SubmitFeedbackHostErr;

export interface KworkIssueMcpDeps {
  getSessionContext: () => {
    sessionId?: string;
    agentKind: 'claude-code' | 'codex' | 'pi';
    workingDir: string;
  };
  /** host 回调:弹确认卡片 → 用户确认后提交到 server。 */
  submit: (req: {
    sessionId: string;
    agentKind: 'claude-code';
    workingDir: string;
    title: string;
    body: string;
    type: 'bug' | 'feature';
    includeRelatedLogs: boolean;
  }) => Promise<SubmitFeedbackHostResult>;
}

export function createKworkIssueMcpServer(deps: KworkIssueMcpDeps): McpServer {
  const server = new McpServer({ name: 'kwork_issue', version: '1.0.0' });

  server.tool(
    SUBMIT_FEEDBACK_TOOL_NAME,
    SUBMIT_FEEDBACK_DESCRIPTION,
    {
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
      include_related_logs: z.boolean().optional().describe(SUBMIT_FEEDBACK_INCLUDE_RELATED_LOGS_DOC),
    },
    async ({ title, body, type, include_related_logs }) => {
      const ctx = deps.getSessionContext();
      if (!ctx.sessionId) {
        return errorPayload(
          'NO_SESSION_CONTEXT',
          `当前 MCP 调用没有绑定 ${BRAND_NAME} session,无法弹出确认卡片。请告知用户在具体会话里发起 issue 提交。`,
        );
      }

      // issue 提交只在 Claude Code harness 下成立(确认卡片的 harness 字段是它)。
      if (ctx.agentKind !== 'claude-code') {
        return errorPayload(
          'UNSUPPORTED_HARNESS',
          `当前会话不是 Claude Code harness,${BRAND_NAME} 的 issue 确认卡片只支持 Claude Code。`,
        );
      }

      const result = await deps.submit({
        sessionId: ctx.sessionId,
        agentKind: ctx.agentKind,
        workingDir: ctx.workingDir,
        title: title.trim(),
        body: body.trim(),
        type,
        includeRelatedLogs: include_related_logs === true,
      });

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
