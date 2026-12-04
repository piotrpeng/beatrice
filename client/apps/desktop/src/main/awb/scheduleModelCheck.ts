/**
 * 自动化任务（MCP schedule_create / schedule_update）的模型校验：模型必须在该引擎的
 * Server 模型目录里。agent 在对话里建任务时模型名是它自己填的，没有这道检查就会给 Codex
 * 任务配上 Claude 的模型、或配上已下架的模型，到点才被悄悄换掉。
 *
 * 读目录失败时退回上次已知快照；两者都没有（没登录 AWB、目录还没读到过）就放行 ——
 * 不知道的时候不拦。
 */

import type { AgentKind } from '@cindy/maker-core';

import { parseAwbRemoteCatalog, toAwbCatalogAgent } from '../../shared/awbRemoteCatalog.js';

import { createAwbNodeClient } from './controlPlane.js';
import { extractAwbModelIds, getAwbModelIdsSnapshot, recordAwbModelCatalog } from './modelCatalogSnapshot.js';

export async function checkAwbScheduleModel(agentKind: string, model: string): Promise<string | null> {
  if (agentKind !== 'claude-code' && agentKind !== 'codex') return null;
  const agent = agentKind as AgentKind;
  let ids: string[] | null;
  try {
    const caps = await createAwbNodeClient().rpc('agent_capabilities', { agent });
    recordAwbModelCatalog(caps, agent);
    ids = extractAwbModelIds(caps);
  } catch {
    ids = getAwbModelIdsSnapshot(agent);
  }
  if (!ids || ids.length === 0) return null;
  const bare = model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : model;
  if (ids.includes(model) || ids.includes(bare)) return null;
  return `模型 ${model} 不在 ${agentKind} 引擎可用的模型里，可选：${ids.join(', ')}。改用其中一个，或不传 model 用默认模型`;
}

/**
 * 自动化任务留空模型时用的模型：Server catalog 里该引擎的起点模型，与新建会话同一口径
 * (`parseAwbRemoteCatalog().startModel`)。读不到目录就报错，不拿写死的模型名顶上。
 */
export async function resolveAwbScheduleStartModel(agentKind: AgentKind): Promise<string> {
  const agent = toAwbCatalogAgent(agentKind);
  if (!agent) throw new Error(`${agentKind} 引擎不在 Kwork Server 上运行，取不到默认模型`);
  let startModel: string | null;
  try {
    const caps = await createAwbNodeClient().rpc('agent_capabilities', { agent });
    recordAwbModelCatalog(caps, agent);
    startModel = parseAwbRemoteCatalog(caps, agent).startModel;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`读取 Server 上 ${agent} 引擎的模型目录失败，无法确定默认模型：${reason}`);
  }
  if (!startModel) throw new Error(`Server 上 ${agent} 引擎的模型目录为空，无法确定默认模型`);
  return startModel;
}
