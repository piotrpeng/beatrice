/**
 * 一次上报的完整编排：授权闸 → 采集 → 发送 → 收尾（标记 / 游标）。
 *
 * 四条路径（例行自动 / 手动 / 崩溃即时 / 启动补传）共用这一条编排，差别只在 `reason`、
 * 锚点、体量上限与收尾动作。
 *
 * 失败语义（需求 §4.5「全链路失败静默」）：任何异常都收敛成一个 `UploadOutcome`，
 * 不抛、不弹错误、不影响业务。IPC 层再把 outcome 翻成错误码给 renderer。
 *
 * 纯逻辑：采集能力、发送能力、闸、标记存储、游标、时钟、随机数全部注入。
 */
// Modified by the Kwork project.

import type { LogUploadReason } from '../../shared/logUpload';
import { AUTO_UPLOAD_MIN_INTERVAL_MS } from './limits';
import { evaluateGate, type ConsentGateDeps } from './consentGate';
import type { ClaimedMarker, PendingMarkerStore } from './pendingMarkers';
import type { LogSinkResult } from './logSink';
import type { CollectResult, LogUploadMeta, LogUploadTarget } from './types';

export type UploadOutcome =
  | { kind: 'uploaded'; uploadCode: string; recordCount: number }
  | { kind: 'skipped-not-configured' }
  | { kind: 'skipped-throttled' }
  | { kind: 'empty' }
  | { kind: 'failed'; status: number }
  | { kind: 'error' };

export interface UploadRunnerDeps {
  gate: ConsentGateDeps;
  /** 已配置的目标；闸放行后必定非 null（闸的第一条就是「未配置」）。 */
  resolveTarget(): LogUploadTarget | null;
  collect(request: {
    reason: LogUploadReason;
    anchors: number[];
    startOffsets?: Record<string, number>;
    lookbackDays?: number;
    recordCap?: number;
    maxBytesTotal?: number;
  }): Promise<CollectResult>;
  send(
    target: LogUploadTarget,
    meta: LogUploadMeta,
    records: CollectResult['records'],
  ): Promise<LogSinkResult>;
  /** 组装环境元数据（uploadCode 由 runner 生成后传入）。 */
  buildMeta(args: {
    uploadCode: string;
    reason: LogUploadReason;
    crashToken?: string;
    crashAtMs?: number;
  }): LogUploadMeta;
  generateUploadCode(): string;
  markers: PendingMarkerStore;
  now(): number;
  log: {
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
  };
  /**
   * 例行自动上报的增量游标。给了才做增量与「每天一次」判定；另外三条路径不传。
   */
  autoCursor?: AutoCursorPort;
  /** 例行上报的窗口、条数与单次字节上限（见 limits 里那三个常量）。 */
  autoLimits?: { lookbackDays: number; recordCap: number; maxBytesTotal: number };
  /** 本地日期键（`YYYY-MM-DD`），例行上报用它判「今天传过了吗」。 */
  todayKey?(): string;
}

/**
 * 例行自动上报要的游标能力。抽成端口而不是直接依赖 `AutoUploadCursor`：runner 的单测
 * 因此不用碰文件系统。
 */
export interface AutoCursorPort {
  offsets(): Record<string, number>;
  lastUploadDate(): string;
  markUploaded(offsets: Record<string, number>, dateKey: string): void;
}

export interface RunUploadRequest {
  reason: LogUploadReason;
  /** 崩溃锚点。手动为空。 */
  anchors: number[];
  /** 本次上报覆盖的已认领标记；成功且非空才清除，失败还原。 */
  claimed: ClaimedMarker[];
  /** 归组令牌：崩溃即时与补传是两次独立上报，靠它在后台归成同一次崩溃。 */
  crashToken?: string;
  crashAtMs?: number;
  /**
   * 确定性编号。例行上报传它（同一天重试才会落进服务端同一份文件，见
   * `uploadCode.deriveDailyUploadCode`）；其余路径缺省现场随机生成。
   */
  uploadCode?: string;
}

/**
 * 自动路径的节流状态。模块级：崩溃-重启-崩溃的循环里每次都是新进程，所以这道闸只挡得住
 * **同一进程内**的连续自动上传（需求 §4.5 的措辞正是「同一进程内」）。跨进程的循环由
 * 「标记只在成功后清除 + 每次启动只补一次」自然限流。
 */
let lastAutoUploadAtMs = 0;

export function resetThrottleForTests(): void {
  lastAutoUploadAtMs = 0;
}

export async function runUpload(
  deps: UploadRunnerDeps,
  request: RunUploadRequest,
): Promise<UploadOutcome> {
  try {
    return await runUploadInner(deps, request);
  } catch (err) {
    // 全链路失败静默:收敛成一个 outcome,绝不让异常冒出去影响业务。
    deps.log.warn('log upload threw (swallowed)', err);
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    return { kind: 'error' };
  }
}

async function runUploadInner(
  deps: UploadRunnerDeps,
  request: RunUploadRequest,
): Promise<UploadOutcome> {
  const verdict = evaluateGate(deps.gate);
  if (verdict.kind === 'denied') {
    // 「未登录」不是用户撤回授权,而是**此刻没有可传的目标**(退出登录 / 凭证还没恢复 /
    // 换服务器)。若在这里清标记,一次「登录态还没就绪的冷启动」就会把上次崩溃的现场永久
    // 删掉(同 2026-08-04 review P1 的形态)。所以只 release(保留标记),等登录回来再补。
    // 游标同理不动:本次没传,下次接着从原地读。
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    return { kind: 'skipped-not-configured' };
  }

  // 「每天一次」:例行路径查上次成功的**日期**,不是查「隔了多久」——跨零点后的第一跳就该
  // 传,而不是从上次上传时刻起再等满 24 小时(那会让「每天一次」实际变成「每 24~48 小时」)。
  const today = deps.todayKey?.() ?? '';
  const isDaily = request.reason === 'auto-daily';
  if (isDaily && deps.autoCursor && today && deps.autoCursor.lastUploadDate() === today) {
    return { kind: 'skipped-throttled' };
  }

  // 崩溃路径的节流:崩溃-重启-崩溃的循环下没有这道闸会把上报刷爆(需求 §4.5)。
  // 例行路径不看它——「今天传过了吗」已经把它限住了。
  if (!isDaily && request.reason !== 'manual') {
    const since = deps.now() - lastAutoUploadAtMs;
    if (lastAutoUploadAtMs > 0 && since < AUTO_UPLOAD_MIN_INTERVAL_MS) {
      // 节流命中:标记还原,下次启动再传(不是丢弃)。
      for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
      return { kind: 'skipped-throttled' };
    }
    lastAutoUploadAtMs = deps.now();
  }

  const target = deps.resolveTarget();
  if (!target) {
    // 闸已经查过一次;这里是防御(闸与解析用同一份配置,理论不可达)。
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    return { kind: 'skipped-not-configured' };
  }

  const collected = await deps.collect({
    reason: request.reason,
    anchors: request.anchors,
    startOffsets: isDaily ? deps.autoCursor?.offsets() : undefined,
    lookbackDays: isDaily ? deps.autoLimits?.lookbackDays : undefined,
    recordCap: isDaily ? deps.autoLimits?.recordCap : undefined,
    maxBytesTotal: isDaily ? deps.autoLimits?.maxBytesTotal : undefined,
  });
  if (collected.records.length === 0) {
    // 采到 0 条:**保留**标记,下次启动重试(需求 §4.5「不丢」)。
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    // 例行路径例外:没有任何新内容也要记「今天传过了」，否则这一整个检查周期里每次
    // 心跳都会重扫一遍同样的文件。游标按采集结果推进（可能只是把空窗口推到 EOF）。
    if (isDaily && deps.autoCursor && today) {
      deps.autoCursor.markUploaded(collected.endOffsets, today);
    }
    deps.log.info('log upload collected 0 records; keeping pending markers', collected.stats);
    return { kind: 'empty' };
  }

  const uploadCode = request.uploadCode ?? deps.generateUploadCode();
  const meta = deps.buildMeta({
    uploadCode,
    reason: request.reason,
    crashToken: request.crashToken,
    crashAtMs: request.crashAtMs,
  });

  const result = await deps.send(target, meta, collected.records);

  if (!result.ok) {
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    // 游标**不动**：没上去的那段必须留在下次的读窗口里，否则这段日志永远不会有第二次机会。
    deps.log.warn(
      `log upload failed: code=${uploadCode} status=${result.status} ` +
        `batches=${result.batches} sentRecords=${result.sentRecords}`,
      result.error,
    );
    return { kind: 'failed', status: result.status };
  }

  // 例行路径：**确认送达之后**才推进游标（含「今天传过了」这个事实）。
  if (isDaily && deps.autoCursor && today) {
    deps.autoCursor.markUploaded(collected.endOffsets, today);
  }

  // 只清**其崩溃窗口确被本次采集覆盖**的标记;没覆盖到的(超大文件里同一天靠后那次崩溃落在
  // 窗口外)保留待下次补传 —— 否则一次「非空但没含这次崩溃」的成功上报会把它永久清掉
  // (2026-08-04 review)。coveredAnchors 的判定见 collect。
  const covered = new Set(collected.coveredAnchors);
  let keptUncovered = 0;
  for (const claim of request.claimed) {
    if (covered.has(claim.marker.crashAtMs)) {
      deps.markers.resolveClaimed(claim);
    } else {
      deps.markers.releaseClaimed(claim);
      keptUncovered += 1;
    }
  }

  deps.log.info(
    `log upload succeeded: code=${uploadCode} reason=${request.reason} ` +
      `records=${result.records} batches=${result.batches} ` +
      `lookbackDays=${collected.stats.lookbackDays} bytesRead=${collected.stats.bytesRead} ` +
      `droppedBySource=${collected.stats.droppedBySource} droppedByCap=${collected.stats.droppedByCap} ` +
      `keptUncoveredMarkers=${keptUncovered}`,
  );

  return { kind: 'uploaded', uploadCode, recordCount: result.records };
}
