/**
 * 「我的 Issue」列表 IPC —— /issues 页面的唯一数据入口。
 *
 * 本文件只做 adapter:参数校验 + 调 myIssuesRuntime 的服务。业务逻辑(两路数据合并、
 * 降级、缓存)在 github-issue/myIssuesService.ts,单测直接打那一层。
 *
 * 返回 { success } 风格:查询失败时 renderer 仍要能渲染(至少给出错误态与空列表),
 * 属于 engineering-conventions §2 明确允许的查询型例外。
 */
// Modified by the Kwork project.

import { BrowserWindow, ipcMain } from 'electron';

import type {
  MyIssuesErrorCode,
  MyIssuesResult,
  MyIssuesSnapshot,
} from '../../shared/myIssues.js';
import { isAwbGitlabIssueUrl } from '../../shared/myIssues.js';
import { getMyIssuesService, getMyIssuesSnapshot } from '../github-issue/myIssuesRuntime.js';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode.js';
import { getAwbHttpClientOrNull } from '../awb/ipc.js';
import { writeMyIssuesSnapshot } from '../github-issue/myIssuesSnapshotStore.js';
import { isStaleAccountScopeError } from '../github-issue/myIssuesService.js';
import { listSubmittedIssues } from '../github-issue/submittedIssueLedger.js';
import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { MAKER_INVOKE, MAKER_PUSH } from './channels.js';

const log = createLogger('maker-ipc/my-issues');

export type MyIssuesListResponse =
  | ({ success: true } & MyIssuesResult)
  | {
      success: false;
      /** 稳定脱敏码,不是原始错误文本 —— renderer 只据它选 i18n 文案。 */
      error: MyIssuesErrorCode;
      items: [];
      githubEnhancement: null;
      githubEnhancementFailed: false;
      degraded: null;
      truncated: false;
    };

export interface MyIssuesSnapshotDeps {
  read: () => MyIssuesSnapshot | null;
}

export interface MyIssuesListDeps {
  list: (options: { force?: boolean }) => Promise<MyIssuesResult>;
}

function asIssueItem(raw: unknown): MyIssuesResult['items'][number] | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const number = Number(item.number);
  if (!Number.isInteger(number) || number < 1) return null;
  const url = typeof item.url === 'string' ? item.url : '';
  if (!isAwbGitlabIssueUrl(url, number)) return null;
  const state = item.state === 'open' || item.state === 'closed' ? item.state : 'unknown';
  const type = item.type === 'bug' || item.type === 'feature' ? item.type : null;
  return {
    number,
    url,
    title: typeof item.title === 'string' ? item.title : `#${number}`,
    type,
    state,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
    updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
    commentCount: typeof item.commentCount === 'number' ? item.commentCount : null,
    sources: ['awb-bot'],
  };
}

function ledgerFallbackItems(): MyIssuesResult['items'] {
  return listSubmittedIssues()
    .filter((record) => isAwbGitlabIssueUrl(record.url, record.number))
    .map((record) => ({
      number: record.number,
      url: record.url,
      title: record.title,
      type: record.type,
      state: 'unknown' as const,
      createdAt: record.submittedAt,
      updatedAt: null,
      commentCount: null,
      sources: ['awb-bot' as const],
    }));
}

export function broadcastMyIssuesChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.MY_ISSUES_CHANGED);
    } catch {
      // 某个窗口挂了不影响别的
    }
  }
}

async function listMyIssuesForCurrentMode(options: { force?: boolean }): Promise<MyIssuesResult> {
  if (!isAwbProductModeEnabled()) {
    return getMyIssuesService().list(options);
  }
  const client = getAwbHttpClientOrNull();
  if (!client) {
    return {
      items: ledgerFallbackItems(),
      githubEnhancement: null,
      githubEnhancementFailed: false,
      degraded: 'not-signed-in',
      truncated: false,
    };
  }
  try {
    const listed = await client.rpc<{
      items?: unknown[];
      truncated?: boolean;
    }>('issue_list', {});
    const items = (listed?.items ?? [])
      .map(asIssueItem)
      .filter((item): item is NonNullable<typeof item> => item !== null);
    try {
      writeMyIssuesSnapshot({
        items,
        githubEnhancement: null,
        cachedAt: new Date().toISOString(),
      });
    } catch (err) {
      log.warn('awb my-issues snapshot write failed', {
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      items,
      githubEnhancement: null,
      githubEnhancementFailed: false,
      degraded: null,
      truncated: listed?.truncated === true,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('awb issue_list failed', { detail: msg });
    return {
      items: ledgerFallbackItems(),
      githubEnhancement: null,
      githubEnhancementFailed: false,
      degraded: 'fetch-failed',
      truncated: false,
    };
  }
}

/**
 * 失败时**只回稳定错误码**。原始 Error.message 可能带 userData 绝对路径
 * (electron-store 初始化失败)或上游响应片段,不得跨 Main/Renderer 边界 ——
 * 细节只进 main 日志(engineering-conventions §2 的收尾要求)。
 */
export async function handleMyIssuesList(
  raw: unknown,
  deps: MyIssuesListDeps = { list: listMyIssuesForCurrentMode },
): Promise<MyIssuesListResponse> {
  const force = !!(raw && typeof raw === 'object' && (raw as { force?: unknown }).force === true);
  try {
    const result = await deps.list({ force });
    return { success: true, ...result };
  } catch (err) {
    // 切号导致结果作废是预期路径(renderer 会按新账号重取),记 debug 不记 warn。
    const stale = isStaleAccountScopeError(err);
    const detail = err instanceof Error ? err.message : String(err);
    if (stale) {
      log.debug('my issues list discarded after account switch', { detail });
    } else {
      log.warn('my issues list failed', { detail });
    }
    return {
      success: false,
      error: stale ? 'stale-account-scope' : 'unexpected',
      items: [],
      githubEnhancement: null,
      githubEnhancementFailed: false,
      degraded: null,
      truncated: false,
    };
  }
}

/**
 * 首屏快照读取。与 list 分开一条 channel 而不是给 list 加 `cachedOnly` 参数:
 * 那样得再引入一个字段区分「缓存是空列表」与「根本没有缓存」,把 list 的契约搞混。
 *
 * 失败一律当「没有快照」返回 null —— 首屏加速拿不到只是回到旧体验,不该变成错误态。
 */
export async function handleMyIssuesSnapshot(
  deps: MyIssuesSnapshotDeps = { read: getMyIssuesSnapshot },
): Promise<MyIssuesSnapshot | null> {
  try {
    return deps.read();
  } catch (err) {
    log.warn('reading the my-issues snapshot failed', {
      detail: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function registerMyIssuesIpc(): void {
  ipcMain.handle(MAKER_INVOKE.MY_ISSUES_SNAPSHOT, (event) => {
    // 快照含 issue 标题与 GitHub 用户名,与 list 同属账号私有数据 —— 同一道来源闸。
    assertTrustedAppRendererEvent(event);
    return handleMyIssuesSnapshot();
  });

  ipcMain.handle(MAKER_INVOKE.MY_ISSUES_LIST, (event, raw: unknown) => {
    // issue 列表含标题、编号与 GitHub 用户名,是账号私有数据,且这条 handler 会代为
    // 发起带登录态的平台请求。只允许 Kwork 自有顶层页面调用:WebView、Ghost 页面、
    // 子 frame 一律拒绝。不可信来源直接 throw,不给它降级数据。
    assertTrustedAppRendererEvent(event);
    return handleMyIssuesList(raw);
  });
}
