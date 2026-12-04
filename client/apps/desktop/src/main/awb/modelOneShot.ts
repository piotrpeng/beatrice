/**
 * AWB model_oneshot RPC adapter.
 *
 * In AWB mode the desktop holds no model credentials — chat runs through
 * cc-mgr on the Server — so assistive one-shot calls (提交信息生成) are made
 * Server-side and billed to the operator there.
 */

import type { AgentKind } from '@cindy/maker-core';

import { getAwbClientOrThrow } from './fsBridge.js';

/** Server 侧的 agent 取值（``awb_node.rpc.AGENT_KINDS``）。pi 不是平台引擎。 */
export type AwbOneShotAgent = 'claude-code' | 'codex';

/**
 * 会话引擎 → Server 的 agent 参数。
 *
 * 只映射平台托管的两个引擎；其余（含 ``pi``）返回 undefined，调用方据此报错——
 * Server 要求 agent 必填且只认这两个，pi 没有平台目录和凭证可走一次性调用。
 */
export function awbOneShotAgent(agentKind: AgentKind | undefined): AwbOneShotAgent | undefined {
  return agentKind === 'codex' || agentKind === 'claude-code' ? agentKind : undefined;
}

export interface AwbOneShotRequest {
  prompt: string;
  maxTokens?: number;
  model?: string;
  /**
   * 该次辅助调用所属的会话引擎。Server 按它取目录、辅助模型标记、凭证与 wire 协议
   * （Claude 讲 Anthropic Messages，Codex 讲 Responses）——两个引擎的辅助模型标记
   * 各存一份。必填；pi 不是平台引擎，直接抛错。
   */
  agentKind: AgentKind;
}

export async function awbModelOneShot(request: AwbOneShotRequest): Promise<string | null> {
  const client = getAwbClientOrThrow();
  const agent = awbOneShotAgent(request.agentKind);
  if (!agent) throw new Error(`model_oneshot does not support agent ${String(request.agentKind)}`);
  const res = await client.rpc<{ text?: string }>('model_oneshot', {
    prompt: request.prompt,
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.model === undefined ? {} : { model: request.model }),
    agent,
  });
  const text = typeof res?.text === 'string' ? res.text.trim() : '';
  return text || null;
}
