/**
 * Maker Memory 的存储层导出,不含提示词规则 (system-prompt.md 走 Vite `?raw`)。
 *
 * 执行节点上的记忆 bundle (`@cindy/maker-kwork-memory`) 只引这个子路径,
 * 不把整个 maker-core (agents / SDK) 打进去。
 */
export * from './types.js';
export {
  MemoryStorage,
  sanitizeWorkdir,
  isServerMemoryScopeKey,
  memoryScopeWorkdir,
  buildMemoryScopeKey,
  memoryScopeDirName,
  buildFilename,
  parseFilename,
  validateSlug,
  SSH_SCOPE_KEY_PREFIX,
  type MemoryStorageMeta,
} from './storage.js';
export {
  resolveMemoryScopeKey,
  __clearMemoryScopeKeyCacheForTests,
  type GitProbe,
  type ResolveMemoryScopeKeyDeps,
} from './scope-resolver.js';
export { MemoryFts } from './fts.js';
export {
  MakerMemoryStore,
  type MakerMemoryStoreDeps,
  type ConsolidateOptions,
  type ConsolidateResult,
} from './store.js';
export {
  MakerMemoryManager,
  buildMemoryReviewPrompt,
  type ServerMemoryBackend,
  type MakerMemoryManagerDeps,
  type MakerMemoryState,
  type SetEnabledResult,
  type SqliteFactory,
} from './manager.js';
