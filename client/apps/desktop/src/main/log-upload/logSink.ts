/**
 * 把采集好的日志送到**当前登录的 Kwork Server**（`client_log_upload` RPC）。
 *
 * 凭证：不持有任何长期密钥。发送复用 `createAwbNodeClient()` 的 operator token
 * （它自带 401 刷新），所以这一层拿到的是一个已经接好鉴权的 `sendBatch`。
 *
 * 时间戳：**原始时间戳一律作为普通字段 `ts` 携带**（需求 §4.8「记录本身保留原始时间戳，
 * 不能用上报时刻覆盖」），服务端另记一个 receivedAt，两者不互相覆盖。
 *
 * 环境元数据走 `meta`（服务端落进 `meta.json`），**同时**把 uploadCode 写进每条记录：
 * 日志文件被单独拷出来看时，凭据仍在正文里。每条多一个短字段的体量代价可以接受。
 *
 * 纯逻辑：`sendBatch` 注入，单测用内存 fake 断言批次切分与失败语义。
 */
// Modified by the Kwork project.

import { BATCH_TIMEOUT_MS, MAX_BATCH_BYTES, MAX_LOGS_PER_BATCH } from './limits';
import type { LogUploadMeta, LogUploadTarget, UploadRecord } from './types';
import { requestErrorMessage } from '../requestErrorMessage';

/** 一批日志在 wire 上的形状，与 Server `client_log_upload` 的入参一致。 */
export interface LogUploadBatch {
  meta: Record<string, string | number>;
  logs: Array<Record<string, string>>;
}

export interface LogSinkDeps {
  /**
   * 发一批到 Server。生产实现是 `createAwbNodeClient().rpc('client_log_upload', batch)`；
   * 抛异常即视为该批失败（网络层或服务端拒收，调用方据此保留待补传标记）。
   */
  sendBatch(batch: LogUploadBatch): Promise<void>;
}

export type LogSinkResult =
  | { ok: true; batches: number; records: number }
  /** status 0 = 网络层失败（离线 / DNS / 超时）。 */
  | { ok: false; batches: number; sentRecords: number; status: number; error?: string };

/** 单条上报记录在 wire 上的形状。值全部是字符串——web tracking 只接受字符串字段。 */
function toWireLog(record: UploadRecord, uploadCode: string): Record<string, string> {
  return {
    ts: record.ts,
    level: record.level,
    src: record.src,
    scope: record.scope,
    msg: record.msg,
    uploadCode,
  };
}

/** 元数据转成 wire 形状：缺失项不写（不写空串，省得后台把 '' 当有效值）。 */
export function toWireTags(meta: LogUploadMeta): Record<string, string | number> {
  const tags: Record<string, string | number> = {
    uploadCode: meta.uploadCode,
    deviceId: meta.deviceId,
    appVersion: meta.appVersion,
    region: meta.region,
    platform: meta.platform,
    arch: meta.arch,
    osVersion: meta.osVersion,
    uiLanguage: meta.uiLanguage,
    reason: meta.reason,
  };
  // 未登录时 userId 为空串:显式写一个空值反而会让后台的「有值/无值」判断变复杂,直接不写。
  if (meta.userId) tags.userId = meta.userId;
  if (meta.crashToken) tags.crashToken = meta.crashToken;
  if (meta.crashAtMs !== undefined) tags.crashAtMs = meta.crashAtMs;
  return tags;
}

/**
 * 单条记录在 `__logs__` 数组里的额外开销：分隔用的逗号。envelope 本身
 * （`__topic__` / `__source__` / `__tags__` / 括号）由 `ENVELOPE_RESERVE_BYTES` 兜。
 */
const PER_RECORD_OVERHEAD_BYTES = 1;

/**
 * 留给 envelope 的字节。`meta` 里有 version / platform / arch / userId / crashToken
 * 这些短串，几百字节量级，这里给 4KB 富余。
 */
const ENVELOPE_RESERVE_BYTES = 4 * 1024;

/**
 * 按条数与字节双上限切批。
 *
 * 字节必须按 **UTF-8** 数（`Buffer.byteLength`）：`JSON.stringify(log).length` 是 UTF-16
 * 码元数，中文一个字符算 1 而实际占 3 字节，emoji 更是 2 : 4——那是**低估**，会让一批在估算
 * 里没超限、编码后实际接近或超过服务端上限，被整批拒收，而崩溃标记因此留着反复重试
 * （2026-08-04 review P2；本函数原先的注释把它写成「保守高估」，方向恰好写反了）。
 *
 * 单条就超过预算时仍然单独成批：正文已在第四层截断过，这里再丢一次不如让服务端按自己的
 * 规则拒，我们据此收到明确的失败。
 */
export function splitBatches(
  records: readonly UploadRecord[],
  uploadCode: string,
): Array<Array<Record<string, string>>> {
  const budget = MAX_BATCH_BYTES - ENVELOPE_RESERVE_BYTES;
  const batches: Array<Array<Record<string, string>>> = [];
  let current: Array<Record<string, string>> = [];
  let currentBytes = 0;
  for (const record of records) {
    const log = toWireLog(record, uploadCode);
    const bytes = Buffer.byteLength(JSON.stringify(log), 'utf8') + PER_RECORD_OVERHEAD_BYTES;
    const wouldExceed =
      current.length >= MAX_LOGS_PER_BATCH ||
      (current.length > 0 && currentBytes + bytes > budget);
    if (wouldExceed) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(log);
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * 单批超时。RPC 通道本身不带超时（`AwbHttpClient.rpc` 不传 signal），没有这道闸时一个挂死的
 * 连接会把整次上报永久卡住 —— 崩溃即时路径正跑在退出链上，卡住比传丢更糟。
 *
 * 超时只是**放弃等待**，底层请求可能仍在飞；真到了那一步，这批会被判失败、标记保留，
 * 下次启动补传会用一个新编号再传一遍。服务器上因此可能出现两份内容相近的日志目录，
 * 这个代价换「不卡住」是划算的。
 */
function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('log upload batch timed out')), BATCH_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * 发送一次上报。批次**串行**发送，任一批失败即整次判失败并停止后续批次。
 *
 * 为什么整次判失败：调用方靠「确实传成功且非空」才清除待补传标记。部分成功当成成功会让
 * 标记被清掉，剩下的记录永远补不上；当成失败最多是下次重传一遍（服务端按 uploadCode 归到
 * 同一个目录，重传只是把同一份日志再追加一次），代价小得多。
 *
 * `target` 只用于日志归因——真正的地址与鉴权都在注入的 `sendBatch` 里。
 */
export async function sendLogs(
  deps: LogSinkDeps,
  target: LogUploadTarget,
  meta: LogUploadMeta,
  records: readonly UploadRecord[],
): Promise<LogSinkResult> {
  void target;
  const tags = toWireTags(meta);
  const batches = splitBatches(records, meta.uploadCode);
  let sentRecords = 0;
  for (let i = 0; i < batches.length; i += 1) {
    try {
      await withTimeout(deps.sendBatch({ meta: tags, logs: batches[i] }));
    } catch (error) {
      // 网络层失败与服务端拒收都收敛成 status 0:调用方只据此「保留待补传标记」,
      // 不做分状态处理,再细分没有消费者。原始原因经脱敏随结果带回，只写本机日志。
      return { ok: false, batches: i, sentRecords, status: 0, error: requestErrorMessage(error) };
    }
    sentRecords += batches[i].length;
  }
  return { ok: true, batches: batches.length, records: sentRecords };
}

export const __testing = { toWireLog, ENVELOPE_RESERVE_BYTES, PER_RECORD_OVERHEAD_BYTES };
