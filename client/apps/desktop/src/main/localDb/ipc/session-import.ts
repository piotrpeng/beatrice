/**
 * Settings → Session Import IPC.
 *
 * Scanning is read-only. Local session rows are written only after the user
 * explicitly selects sessions and confirms import in Settings.
 */
// Modified by the Kwork project.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ipcMain, type WebContents } from 'electron';

import { getCurrentDbClientUserId, getDbClient } from '../client/current.js';
import { createLogger } from '../../logger.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import {
  importExternalCodexMessagesForSession,
  importExternalCodexSessions,
  resolveRolloutPath,
  scanExternalCodexSessions,
} from '../../maker-host/codex-local-sessions.js';
import {
  importExternalClaudeCodeMessagesForSession,
  importExternalClaudeCodeSessions,
  findClaudeSessionFileById,
  scanExternalClaudeCodeSessions,
} from '../../maker-host/claude-local-sessions.js';
import { dialogueWorkspaceRootDir } from '../dialogueWorkspace.js';
import {
  normalizeWorkingDirForGrouping,
  normalizeWorkingDirForStorage,
} from '../../../shared/workingDir.js';
import { resolveAwbWorkspaceTarget } from '../../../shared/awbWorkspaceTarget.js';
import { AWB_DEFAULT_WORKDIR, isDialogueWorkdir } from '../../../shared/awbProfile.js';
import { importLocalFolderAsWorkspace } from '../../awb/importLocalFolder.js';
import { placeImportedSessionOnServer } from '../../awb/importedSessionResume.js';

const log = createLogger('session-import');

type ImportSource = 'codex' | 'claude';
type SidebarBucket = 'project' | 'dialogue';

interface ImportCandidate {
  key: string;
  source: ImportSource;
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  archived: boolean;
  sidebarBucket: SidebarBucket;
  projectDir: string | null;
}

interface SessionImportScanResult {
  sources: {
    codexHomes: string[];
    claudeRoots: string[];
  };
  candidates: ImportCandidate[];
  rejected: {
    codex: number;
    claude: number;
    existing: number;
  };
  currentProjectDirs: string[];
}

interface SessionImportRequest {
  items?: Array<{ source?: unknown; id?: unknown; projectDir?: unknown }>;
  /** 产品模式:导入时把项目目录上传成 Server 工作区,并把会话转成 Kwork 会话。 */
  toAwb?: unknown;
  /** 产品模式:导入即转成 Kwork 会话时,新会话沿用的模型 / 权限偏好。 */
  defaults?: {
    model?: unknown;
    effort?: unknown;
    permissionMode?: unknown;
    fastMode?: unknown;
  };
}

interface SessionImportScanRequest {
  force?: unknown;
}

interface NormalizedImportItem {
  source: ImportSource;
  id: string;
  /** 本机项目目录;null = 对话类会话,没有项目。 */
  projectDir: string | null;
}

interface ImportUploadFailure {
  dir: string;
  count: number;
  message: string;
}

export const SESSION_IMPORT_PROGRESS_CHANNEL = 'local-db:session-import:progress';

interface NormalizedImportDefaults {
  model: string | null;
  effort: string;
  permissionMode: string;
  fastMode: boolean;
}

interface CodexProjectLinkRequest {
  workingDir?: unknown;
}

const SESSION_IMPORT_SCAN_CACHE_TTL_MS = 30_000;

let cachedSessionImportScan: { scope: string; result: SessionImportScanResult; expiresAt: number } | null = null;
let inFlightSessionImportScan: {
  scope: string;
  force: boolean;
  promise: Promise<SessionImportScanResult>;
} | null = null;
let sessionImportScanCacheVersion = 0;

export function registerSessionImportIpc(): void {
  invalidateSessionImportScanCache();

  ipcMain.handle('local-db:session-import:scan', async (_e, request?: SessionImportScanRequest): Promise<SessionImportScanResult> => {
    const force = request?.force === true;
    const cacheScope = currentSessionImportScanCacheScope();
    if (
      !force &&
      cachedSessionImportScan &&
      cachedSessionImportScan.scope === cacheScope &&
      cachedSessionImportScan.expiresAt > Date.now()
    ) {
      return cachedSessionImportScan.result;
    }
    if (
      inFlightSessionImportScan &&
      inFlightSessionImportScan.scope === cacheScope &&
      (!force || inFlightSessionImportScan.force)
    ) {
      return inFlightSessionImportScan.promise;
    }

    const scanCacheVersion = ++sessionImportScanCacheVersion;
    const scanPromise = runSessionImportScan()
      .then((result) => {
        if (scanCacheVersion === sessionImportScanCacheVersion) {
          cachedSessionImportScan = {
            scope: cacheScope,
            result,
            expiresAt: Date.now() + SESSION_IMPORT_SCAN_CACHE_TTL_MS,
          };
        }
        return result;
      })
      .finally(() => {
        if (inFlightSessionImportScan?.promise === scanPromise) {
          inFlightSessionImportScan = null;
        }
      });

    inFlightSessionImportScan = { scope: cacheScope, force, promise: scanPromise };
    return scanPromise;
  });

  ipcMain.handle('local-db:session-import:import', async (e, request: SessionImportRequest) => {
    const items = normalizeImportRequest(request);
    // 产品模式:先上传,再导入。上传失败的那组一条都不写,否则会留下一条转不成
    // Kwork 会话、本机 CLI 又不该拉起的半成品。
    const upload = request?.toAwb === true
      ? await uploadImportProjectDirs(items, (e as { sender?: WebContents } | undefined)?.sender)
      : null;
    const selected = upload ? items.filter((item) => upload.targets.has(item)) : items;
    const codexIds = selected.filter((item) => item.source === 'codex').map((item) => item.id);
    const claudeIds = selected.filter((item) => item.source === 'claude').map((item) => item.id);
    const [codex, claude] = await Promise.all([
      importExternalCodexSessions(codexIds),
      importExternalClaudeCodeSessions(claudeIds),
    ]);
    // 非产品模式是原版导入路径(会话留在本机、由本机 CLI 续),不转换。
    let converted = 0;
    const failures = [...(upload?.failures ?? [])];
    for (const item of selected) {
      const workingDir = upload?.targets.get(item);
      if (!workingDir) continue;
      try {
        await convertImportedSessionToAwb({ ...item, workingDir }, normalizeImportDefaults(request));
        converted += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('imported session conversion failed', { source: item.source, id: item.id, err: message });
        failures.push({ dir: item.projectDir ?? item.id, count: 1, message });
      }
    }
    invalidateSessionImportScanCache();
    return {
      inserted: codex.inserted + claude.inserted,
      updated: codex.updated + claude.updated,
      scanned: codex.scanned + claude.scanned,
      converted,
      failures,
    };
  });

  ipcMain.handle('local-db:session-import:link-codex-project', async (_e, request: CodexProjectLinkRequest) => {
    const projectDir = normalizeWorkingDir(typeof request?.workingDir === 'string' ? request.workingDir : null);
    if (!projectDir) {
      throwIpcError('INVALID_PARAMS', 'workingDir is required');
    }
    if (isManagedDialogueWorkingDir(projectDir)) {
      log.info('Codex project link skipped for managed dialogue workspace', { projectDir });
      return {
        matched: 0,
        inserted: 0,
        updated: 0,
        scanned: 0,
      };
    }
    const scan = await scanExternalCodexSessions();
    const ids = scan.candidates
      .filter((item) => (
        !item.projectless &&
        !isManagedDialogueWorkingDir(item.cwd) &&
        isSameOrChildWorkingDir(item.cwd, projectDir)
      ))
      .map((item) => item.id);
    const result = await importExternalCodexSessions(ids);
    invalidateSessionImportScanCache();
    log.info('Codex project link complete', {
      projectDir,
      matched: ids.length,
      inserted: result.inserted,
      updated: result.updated,
    });
    return {
      matched: ids.length,
      inserted: result.inserted,
      updated: result.updated,
      scanned: result.scanned,
    };
  });
}

/**
 * 按本机项目目录分组,每组上传一次成为新的 Server 工作区(与「打开本机文件夹」
 * 同一条 zip 链路),返回每条会话该落的工作区。
 *
 * 不上传、直接落 `default` 的:对话类会话、主目录或盘符根目录(整个打包会扫很久,
 * 多半还超上限)、本机已不存在的目录(历史照样能续)。
 */
async function uploadImportProjectDirs(
  items: NormalizedImportItem[],
  sender: WebContents | undefined,
): Promise<{ targets: Map<NormalizedImportItem, string>; failures: ImportUploadFailure[] }> {
  const targets = new Map<NormalizedImportItem, string>();
  const groups = new Map<string, { dir: string; items: NormalizedImportItem[] }>();
  for (const item of items) {
    const dir = await uploadableProjectDir(item.projectDir);
    if (!dir) {
      targets.set(item, AWB_DEFAULT_WORKDIR);
      continue;
    }
    const key = workingDirCompareKey(dir);
    const group = groups.get(key) ?? { dir, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }

  const failures: ImportUploadFailure[] = [];
  let index = 0;
  for (const { dir, items: groupItems } of groups.values()) {
    index += 1;
    if (sender && !sender.isDestroyed()) {
      sender.send(SESSION_IMPORT_PROGRESS_CHANNEL, {
        name: path.basename(dir),
        index,
        total: groups.size,
      });
    }
    try {
      const { workingDir } = await importLocalFolderAsWorkspace({ localPath: dir });
      for (const item of groupItems) targets.set(item, workingDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn('session import project upload failed', { dir, err: message });
      failures.push({ dir, count: groupItems.length, message });
    }
  }
  return { targets, failures };
}

async function uploadableProjectDir(raw: string | null): Promise<string | null> {
  if (!raw) return null;
  const dir = path.resolve(raw);
  if (dir === path.parse(dir).root) return null;
  if (workingDirCompareKey(dir) === workingDirCompareKey(os.homedir())) return null;
  const st = await fs.stat(dir).catch(() => null);
  return st?.isDirectory() ? dir : null;
}

/**
 * 把刚导入的本机 CLI 会话原地转成一条 Kwork(AWB)会话,引擎保持不变:
 * 本机 Codex 会话转成 AWB Codex 会话,本机 Claude 会话转成 AWB Claude 会话。
 *
 * 为什么是原地转换而不是「只读存档 + 交接到新会话」:导入的会话在产品模式下没有
 * 第二种归宿——本机 Codex / Claude CLI 在这里都不该被拉起。与其留一条谁都不能用的
 * 壳子再让用户手动交接,不如导入这一步就把它变成能用的。
 *
 * 几件事必须在同一次里做完,少一件用户就会看到半成品:
 *  1. 消息当场读进库(原版是打开会话时才从本机 rollout 懒加载的),会话自包含,
 *     本机记录以后被清理也不影响显示。
 *  2. 历史行标上产出它们的引擎,否则它们会回落成会话当前值,来源信息丢失。
 *  3. 本机那份原生会话记录放进 Server 上同一引擎的目录,Server 会话的 resume_id
 *     指向原生编号:首次发送就是引擎原生续接,不经过文字交接。
 *  4. 会话行改成 AWB + 上传出来的工作区。
 *
 * 任何一步失败就整条不转,会话留在导入前的样子,由调用方报给用户。
 *
 * 模型 / 权限偏好(defaults)只对 Claude 会话生效:它取自 renderer 的 Claude 草稿,
 * 套到 Codex 会话上会写进一个 Claude 模型 id 和 Claude 的权限档位。Codex 会话沿用
 * 导入时从 rollout 读到的自己那份。
 */
async function convertImportedSessionToAwb(
  item: NormalizedImportItem & { workingDir: string },
  defaults: NormalizedImportDefaults,
): Promise<void> {
  const sessionId = `${item.source}-${item.id}`;
  const row = await getDbClient().queryOne<{
    agentKind: string;
    model: string | null;
    effort: string | null;
    permissionMode: string | null;
    fastMode: number | null;
  }>(
    `SELECT agent_kind AS agentKind, model, effort,
            permission_mode AS permissionMode, fast_mode AS fastMode
     FROM sessions WHERE id = ? AND status != 'deleted' LIMIT 1`,
    [sessionId],
  );
  if (!row) return;

  const fromDbKind = row.agentKind === 'codex' ? 'codex' : 'cc';
  const localPath = fromDbKind === 'codex'
    ? resolveRolloutPath(item.id)
    : await findClaudeSessionFileById(item.id);
  if (!localPath) throw new Error(`local ${item.source} session file not found: ${item.id}`);

  if (item.source === 'codex') {
    await importExternalCodexMessagesForSession(sessionId);
  } else {
    await importExternalClaudeCodeMessagesForSession(sessionId);
  }
  await getDbClient().exec(
    'UPDATE messages SET agent_kind = ? WHERE session_id = ? AND agent_kind IS NULL',
    [fromDbKind, sessionId],
  );

  // 先放记录、绑 Server 会话,最后才改会话行:中间任何一步失败,会话都还是导入前
  // 的样子,不会变成「看着转好了、首发却没有上下文」。绑定把 sdk_session_id 写成
  // `awb:<id>`,原生编号改由 Server 的 resume_id 持有。
  await placeImportedSessionOnServer({
    desktopSessionId: sessionId,
    engine: fromDbKind === 'codex' ? 'codex' : 'claude',
    nativeId: item.id,
    localPath,
    workingDir: item.workingDir,
  });

  const target = resolveAwbWorkspaceTarget(item.workingDir);
  // defaults 来自 renderer 的 Claude 草稿偏好,只能套给 Claude 会话。
  const applyDefaults = fromDbKind === 'cc';
  await getDbClient().exec(
    `UPDATE sessions
     SET agent_kind = ?,
         remote_host_id = ?,
         working_dir = ?,
         model = ?,
         effort = ?,
         permission_mode = ?,
         fast_mode = ?,
         updated_at = ?
     WHERE id = ?`,
    [
      fromDbKind,
      target.remoteHostId,
      item.workingDir,
      applyDefaults ? (defaults.model ?? row.model) : row.model,
      applyDefaults ? defaults.effort : row.effort,
      applyDefaults ? defaults.permissionMode : row.permissionMode,
      applyDefaults ? (defaults.fastMode ? 1 : 0) : (row.fastMode ?? 0),
      Date.now(),
      sessionId,
    ],
  );

  log.info('imported session converted to AWB', {
    sessionId,
    fromDbKind,
    workingDir: item.workingDir,
  });
}

async function runSessionImportScan(): Promise<SessionImportScanResult> {
  const currentProjectDirs = await readCurrentProjectDirs();
  const [codex, claude] = await Promise.all([
    scanExternalCodexSessions(),
    scanExternalClaudeCodeSessions(),
  ]);
  const existingSdkSessionKeys = await readExistingSdkSessionKeys();
  let existingCount = 0;
  let managedDialogueCount = 0;

  const candidates: ImportCandidate[] = [
    ...codex.candidates.flatMap((item): ImportCandidate[] => {
      if (existingSdkSessionKeys.has(`codex:${item.id}`)) {
        existingCount += 1;
        return [];
      }
      const cwd = normalizeWorkingDirForStorage(item.cwd) ?? item.cwd;
      const projectDir = normalizeWorkingDir(cwd);
      if (isManagedDialogueWorkingDir(projectDir)) {
        existingCount += 1;
        managedDialogueCount += 1;
        return [];
      }
      // 无项目 Codex 会话仍保留原 cwd 供 resume / 文件访问使用，
      // 但这个 cwd 不应该作为侧边栏项目根目录。
      return [{
        key: `codex:${item.id}`,
        source: 'codex',
        id: item.id,
        title: item.title,
        cwd,
        updatedAt: new Date(item.updatedAt).toISOString(),
        archived: item.archived,
        sidebarBucket: item.projectless ? 'dialogue' : 'project',
        projectDir: item.projectless ? null : projectDir,
      }];
    }),
    ...claude.candidates.flatMap((item): ImportCandidate[] => {
      // 同 sdk id 已有任何存活会话行(项目或对话)都不再出候选:分享导入
      // 的 dialogue 会话转录也落在 ~/.claude/projects 下且其内嵌 cwd 是 A 机路径,
      // 只拦 project 会让它变成「点了导入也没反应」的幽灵候选(写侧 upsert 会
      // 因非 claude- 前缀行直接 skip)。
      if (existingSdkSessionKeys.has(`claude:${item.id}`)) {
        existingCount += 1;
        return [];
      }
      const cwd = normalizeWorkingDirForStorage(item.cwd) ?? item.cwd;
      const projectDir = normalizeWorkingDir(cwd);
      if (isManagedDialogueWorkingDir(projectDir)) {
        existingCount += 1;
        managedDialogueCount += 1;
        return [];
      }
      return [{
        key: `claude:${item.id}`,
        source: 'claude',
        id: item.id,
        title: item.title,
        cwd,
        updatedAt: new Date(item.updatedAt).toISOString(),
        archived: item.archived,
        sidebarBucket: 'project',
        projectDir,
      }];
    }),
  ].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  log.info('session import scan complete', {
    codexHomes: codex.homes.length,
    claudeRoots: claude.roots.length,
    candidates: candidates.length,
    rejectedCodex: codex.rejectedCount,
    rejectedClaude: claude.rejectedCount,
    existing: existingCount,
    managedDialogue: managedDialogueCount,
  });

  return {
    sources: {
      codexHomes: codex.homes,
      claudeRoots: claude.roots,
    },
    candidates,
    rejected: {
      codex: codex.rejectedCount,
      claude: claude.rejectedCount,
      existing: existingCount,
    },
    currentProjectDirs: [...currentProjectDirs].sort(),
  };
}

function invalidateSessionImportScanCache(): void {
  sessionImportScanCacheVersion += 1;
  cachedSessionImportScan = null;
  inFlightSessionImportScan = null;
}

function currentSessionImportScanCacheScope(): string {
  return getCurrentDbClientUserId() ?? '__no-current-db-user__';
}

function normalizeImportRequest(request: SessionImportRequest): NormalizedImportItem[] {
  if (!request || !Array.isArray(request.items)) return [];
  const out: NormalizedImportItem[] = [];
  for (const item of request.items) {
    const source = item.source === 'codex' || item.source === 'claude' ? item.source : null;
    const id = typeof item.id === 'string' ? item.id : '';
    const projectDir =
      typeof item.projectDir === 'string' && item.projectDir.trim() ? item.projectDir.trim() : null;
    if (source && id) out.push({ source, id, projectDir });
  }
  return out;
}

function normalizeImportDefaults(request: SessionImportRequest): NormalizedImportDefaults {
  const raw = request?.defaults ?? {};
  return {
    model: typeof raw.model === 'string' && raw.model ? raw.model : null,
    effort: typeof raw.effort === 'string' && raw.effort ? raw.effort : 'medium',
    permissionMode:
      typeof raw.permissionMode === 'string' && raw.permissionMode ? raw.permissionMode : 'auto',
    fastMode: raw.fastMode === true,
  };
}

async function readExistingSdkSessionKeys(): Promise<Set<string>> {
  const rows = await getDbClient().query<{
    agentKind: string;
    sdkSessionId: string | null;
  }>(`
    SELECT agent_kind AS agentKind, sdk_session_id AS sdkSessionId
    FROM sessions
    WHERE status != 'deleted'
      AND sdk_session_id IS NOT NULL
  `);
  const out = new Set<string>();
  for (const row of rows) {
    if (!row.sdkSessionId) continue;
    if (row.agentKind === 'codex') out.add(`codex:${row.sdkSessionId}`);
    if (row.agentKind === 'cc') out.add(`claude:${row.sdkSessionId}`);
  }
  return out;
}

async function readCurrentProjectDirs(): Promise<Set<string>> {
  const rows = await getDbClient().query<{
    id: string;
    workingDir: string | null;
    userSendAt: number | null;
  }>(`
    SELECT id, working_dir AS workingDir, user_send_at AS userSendAt
    FROM sessions
    WHERE source = 'desktop' AND status != 'deleted'
  `);
  const out = new Set<string>();
  for (const row of rows) {
    if (row.userSendAt == null || isDialogueWorkdir(row.workingDir, row.id)) continue;
    const dir = normalizeWorkingDir(row.workingDir);
    if (dir) out.add(dir);
  }
  return out;
}

function normalizeWorkingDir(raw: string | null | undefined): string | null {
  return normalizeWorkingDirForGrouping(raw);
}

function workingDirCompareKey(dir: string): string {
  const normalized = normalizeWorkingDir(dir) ?? dir;
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isSameOrChildWorkingDir(candidate: string | null | undefined, projectDir: string): boolean {
  const candidateDir = normalizeWorkingDir(candidate);
  const targetDir = normalizeWorkingDir(projectDir);
  if (!candidateDir || !targetDir) return false;
  const candidateKey = workingDirCompareKey(candidateDir);
  const targetKey = workingDirCompareKey(targetDir);
  return candidateKey === targetKey || candidateKey.startsWith(`${targetKey}/`);
}

function isManagedDialogueWorkingDir(dir: string | null | undefined): boolean {
  const root = normalizeWorkingDir(dialogueWorkspaceRootDir());
  return !!root && isSameOrChildWorkingDir(dir, root);
}
