/**
 * 拿到服务端新目录后,把本地存过的失效模型选择就地降级。
 *
 * 挂载点:`main/awb/ipc.ts` 收到 `model_list` / `agent_capabilities` 回包处 —— 那是
 * 「服务端目录进来了」的唯一收敛点。判定是纯函数(见 `reconcileModelChoice.ts`),
 * 本文件只负责取存量、按判定结果落盘、并把改动通知给 renderer。
 *
 * 覆盖的存量(「本地存了一个具体模型 id、之后被取出来用」的地方):
 *   - 子agent 模型覆盖(subagent-model-settings.json)→ 清为「不指定」,回到继承父会话。
 *     这是子agent 的本来语义:硬塞一个目录里的第一个可能选到便宜档,反而更意外。
 *   - 定时任务(schedules.model)→ 换成目录第一个。任务必须有具体模型才能跑,
 *     与 `reconcileSessionModel` 对会话的处理同口径(桌面新建会话也取目录第一个)。
 *
 * **不覆盖**辅助模型(voice-input-models.json)与幽灵能力覆盖(ghost-cindy-prefs.json):
 * 前者是管理员配的平台级档位,AWB 下客户端根本不读它(请求短路到服务端
 * model_oneshot,模型由服务端决定,不在目录里会明确报 model_not_found);后者的取值
 * 词汇表是图像/视频/embedding 目录的 id,与模型分组不同源。两处都不属这条链,别当
 * 待补缺口。理由见 docs/adr/0015-模型分组的效力边界与客户端降级.md。
 *
 * 两个引擎按各自目录走,不串。目录未知/为空一律不动(见纯函数注释)。
 *
 * 订阅模式同样覆盖 —— 它走同一条目录管线,Claude 官方上下架模型时一样生效。
 *
 * 重依赖(scheduler storage / 变更广播)走动态 import:`awb/ipc.ts` 是启动早期就注册
 * 的模块,静态拉进 scheduler-host → maker-ipc/register 这条长链会把整棵依赖树提前
 * 实例化。与 learn-host 引用 awb/ipc 的写法一致。
 */

import { BrowserWindow } from 'electron';

import type { AgentKind } from '@cindy/maker-core';

import { createLogger } from '../logger.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { getAwbModelIdsSnapshot } from './modelCatalogSnapshot.js';
import { fallbackModelChoice, isModelChoiceStale } from './reconcileModelChoice.js';

const log = createLogger('awb:model-choice-reconcile');

/** 降级事件,推给 renderer 在对应设置页 / 任务页 / 会话里显示提示。 */
export interface ModelChoiceDowngradedEvent {
  engine: AgentKind;
  /** 哪处的选择被降级。 */
  scope: 'subagent' | 'schedule' | 'session';
  /** 原模型(已离开目录)。 */
  from: string;
  /** 降级后的模型;null = 清为「不指定」(子agent 跟随父会话)。 */
  to: string | null;
  /** scope='schedule' 时的任务 id。 */
  scheduleId?: string;
  /** scope='session' 时的会话 id。 */
  sessionId?: string;
}

/**
 * 按这次拿到目录的 agent,降级它名下存过的失效模型。
 *
 * 返回被改动的项数(0 = 无需改动),供调用方与测试断言。
 */
export async function applyModelChoiceReconcile(agent: AgentKind): Promise<number> {
  if (agent !== 'claude-code' && agent !== 'codex') return 0;
  const catalogIds = getAwbModelIdsSnapshot(agent);
  if (!catalogIds || catalogIds.length === 0) return 0;

  let changed = 0;
  changed += await reconcileSubagentModel(agent, catalogIds);
  changed += await reconcileScheduleModels(agent, catalogIds);
  if (changed > 0) {
    log.info('stale local model choices downgraded', { agent, changed });
  }
  return changed;
}

/**
 * 子agent 覆盖:模型不在目录里就清为「不指定」(跟随父会话)。
 *
 * 用 store 的 patch 写入路径而不是直接写文件:它负责「模型没了、绑定的 providerId
 * 也要一起清」这条配对不变量,并保持 customizedKeys 一致 —— 直接改文件会留下
 * 「有来源无模型」的孤儿键,UI 上显示「已自定义」却是空的。
 */
async function reconcileSubagentModel(agent: AgentKind, catalogIds: string[]): Promise<number> {
  const store = await import('../maker-host/subagent-model-settings-store.js');
  const settings = store.readSubagentModelSettings();
  const field = agent === 'codex' ? 'codex' : 'claudeCode';
  const previous = settings[field];
  if (!isModelChoiceStale({ model: previous, catalogIds })) return 0;
  // 显式写 null = 清除该项 override(回到「不指定」/ 继承父会话),而不是换成目录
  // 第一个 —— 见文件头说明。
  store.writeSubagentModelSettingsPatch({
    [field]: null,
    ...(agent === 'codex' ? { codexProviderId: null } : { claudeCodeProviderId: null }),
  });
  log.info('subagent model override cleared (left catalog)', {
    agent,
    previous,
  });
  publishDowngrade({ engine: agent, scope: 'subagent', from: String(previous), to: null });
  return 1;
}

/**
 * 定时任务:模型不在目录里就换成目录第一个。
 *
 * storage 只在 scheduler 启动后才存在;冷启动(还没 startScheduler)时返回 0 —— 那时
 * 也没有任务在跑,等下一次目录刷新再对账即可。
 */
async function reconcileScheduleModels(agent: AgentKind, catalogIds: string[]): Promise<number> {
  const schedulerHost = await import('../scheduler-host/index.js');
  const storage = schedulerHost.getScheduleStorageIfInitialized();
  if (!storage) return 0;
  const scheduleIpc = await import('../maker-ipc/schedule.js');
  let changed = 0;
  try {
    const schedules = await storage.list();
    for (const schedule of schedules) {
      // 只对账模型属于这个引擎、且存了具体模型的任务。显式选了 Harness 的任务,模型
      // 归 modelAgentKind 的目录;没选的跟随绑定任务的 agentKind。没存模型的走默认路由,
      // 不在这里插手。
      if ((schedule.modelAgentKind ?? schedule.agentKind) !== agent) continue;
      if (!isModelChoiceStale({ model: schedule.model, catalogIds })) continue;
      const next = fallbackModelChoice({ model: schedule.model, catalogIds });
      if (!next || next === schedule.model) continue;
      const previous = String(schedule.model);
      await storage.update(schedule.id, { model: next });
      scheduleIpc.broadcastSchedulerChanged(schedule.id);
      // 任务页/侧栏据此重读该任务并显示降级提示。
      log.info('schedule model downgraded (left catalog)', {
        agent,
        scheduleId: schedule.id,
        previous,
        model: next,
      });
      publishDowngrade({
        engine: agent,
        scope: 'schedule',
        from: previous,
        to: next,
        scheduleId: schedule.id,
      });
      changed += 1;
    }
  } catch (err) {
    // 对账失败不该影响目录本身的读取与返回。
    log.warn('schedule model reconcile failed', {
      agent,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return changed;
}

/** 广播一条降级事件;renderer 收不到也不影响降级本身(已落盘)。 */
function publishDowngrade(event: ModelChoiceDowngradedEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.MODEL_CHOICE_DOWNGRADED, event);
    } catch (err) {
      log.warn('model choice downgrade broadcast failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * 会话模型被降级的去重表。`reconcileAwbSessionModel` 每次建 createOpts 都会跑
 * (send 懒建 / Orca 唤醒 / scheduler / IM 接管…),而回写 sessions 表是 fire-and-forget ——
 * 库慢一拍时同一个 `from → to` 会被对账多次。同一会话的同一对 `from → to` 只提示一次,
 * 否则用户每发一条消息就吃一个 toast。
 */
const announcedSessionDowngrades = new Set<string>();

/**
 * 会话模型不在目录里、已就地降级时推一条提示(让用户知道 chip 上的模型为什么变了)。
 *
 * 与子agent / 定时任务不同,**会话这条只提示、不在这里落盘** —— 落盘与回写由
 * `reconcileAwbSessionModel` 自己做(它才知道新版 model 与是哪个 row)。这里只负责
 * 「只推一次」。
 */
export function publishSessionModelDowngraded(input: {
  engine: AgentKind;
  sessionId: string;
  from: string;
  to: string;
}): void {
  const key = `${input.engine}:${input.sessionId}:${input.from}->${input.to}`;
  if (announcedSessionDowngrades.has(key)) return;
  announcedSessionDowngrades.add(key);
  publishDowngrade({
    engine: input.engine,
    scope: 'session',
    from: input.from,
    to: input.to,
    sessionId: input.sessionId,
  });
}
