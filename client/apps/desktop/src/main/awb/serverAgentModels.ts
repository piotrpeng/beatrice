import { parseAwbRemoteCatalog, type AwbCatalogAgent, type AwbModelDescriptor } from '../../shared/awbRemoteCatalog.js';

import { createAwbNodeClient } from './controlPlane.js';
import { getAwbModelIdsSnapshot, recordAwbModelCatalog } from './modelCatalogSnapshot.js';

/** Server 上该引擎当下可选的模型（含 effort 档位）；读不到目录时抛错，由调用方报给用户。 */
export async function fetchAwbAgentModels(agent: AwbCatalogAgent): Promise<AwbModelDescriptor[]> {
  const caps = await createAwbNodeClient().rpc('agent_capabilities', { agent });
  recordAwbModelCatalog(caps, agent);
  return parseAwbRemoteCatalog(caps, agent).capabilities.availableModels;
}

/**
 * 会话起点前确保该引擎的 Server 目录快照已读过:窗口 / 档位 / 模型清单都从快照取,
 * 快照冷着(换账号刚 reset、无界面的定时任务)时会静默回落到本地目录。读失败不阻断启动。
 */
export async function ensureAwbModelCatalogSnapshot(agent: AwbCatalogAgent): Promise<void> {
  if (getAwbModelIdsSnapshot(agent) !== null) return;
  try {
    await fetchAwbAgentModels(agent);
  } catch {
    // 保持冷快照,各读侧按「不知道」处理。
  }
}
