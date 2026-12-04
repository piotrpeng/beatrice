/**
 * prompt-recommendation-settings-store —— 输入框推荐提示词开关的 main 端持久化 source of truth。
 *
 * 文件: <userData>/prompt-recommendation-settings.json
 *   { "enabled": true }
 *
 * 默认开启。放在 main 侧而不是 renderer localStorage:推荐会向 Server 的
 * model_oneshot 发付费调用,开关得按账户隔离(ownerScopedUserDataPath),
 * 并与压缩阈值等既有设置项同构、共用崩溃兜底。
 *
 * 同步 R/W —— 文件极小, Electron main 已是 background, 不会卡 renderer 主线程。
 * read 失败 (corrupt JSON / 文件不存在) → 走默认值, 同时清掉坏文件避免反复报错。
 */

import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';
import { getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';

const log = desktopMakerLogger.child('prompt-recommendation-settings-store');

const DEFAULT_ENABLED = true;

interface PromptRecommendationSettings {
  enabled: boolean;
}

function settingsFilePath(rootPath?: string): string {
  return path.join(rootPath ?? ownerScopedUserDataPath(), 'prompt-recommendation-settings.json');
}

function normalize(raw: unknown): PromptRecommendationSettings {
  if (!raw || typeof raw !== 'object') return { enabled: DEFAULT_ENABLED };
  const r = raw as Record<string, unknown>;
  return { enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_ENABLED };
}

const stores = new Map<
  string,
  ReturnType<typeof createOverrideSettingsFile<PromptRecommendationSettings>>
>();

function currentStore() {
  const ownerRoot = getActiveAppSession().dataOwnerId ? ownerScopedUserDataPath() : null;
  const key = ownerRoot ?? '<no-session>';
  let store = stores.get(key);
  if (!store) {
    store = createOverrideSettingsFile<PromptRecommendationSettings>({
      filePath: () => settingsFilePath(ownerRoot ?? undefined),
      defaults: { enabled: DEFAULT_ENABLED },
      normalize,
      log,
      label: 'prompt-recommendation',
    });
    stores.set(key, store);
  }
  return store;
}

/** 同步读取推荐提示词开关。第一次从磁盘读, 后续走内存 cache。 */
export function readPromptRecommendationEnabled(): boolean {
  return currentStore().read().enabled;
}

/** 写入推荐提示词开关, 落盘 + 更新 cache。 */
export function writePromptRecommendationEnabled(enabled: boolean): boolean {
  currentStore().writePatch({ enabled });
  log.info('prompt recommendation setting written', { enabled });
  return enabled;
}
