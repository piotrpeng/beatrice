/**
 * 例行自动上报的**增量游标**。
 *
 * 记两件事：
 *  - 每个日志文件已经**成功传完**的字节数（`files`）——下次从那里往后读，不重传；
 *  - 最近一次成功的上报日期（`lastUploadDate`）——「每天一次」就靠它判。
 *
 * 为什么必须有字节级游标：例行上报一天跑一次，而 main-*.log 是**按天**滚的，一天里
 * 应用可能重启多次、日志持续追加。只按「今天传过了吗」判会整份重传；只按文件 mtime 判
 * 会在应用连开几天时永远跳过同一份文件。按字节推进是唯一既「不重」又「不丢」的做法。
 *
 * File: `<userData>/log-upload-cursor.json`。写入走 tmp + rename，崩溃在中途也不会留下
 * 半截 JSON——一份坏游标最多让下次多传一段（内容重复），不会丢东西，所以读坏时按空处理
 * 而不报错。这与「崩溃标记读不出来必须判 unknown」是两种取向，区别在于代价：那边丢了
 * 就永久没有，这边最坏只是重复。
 *
 * 纯逻辑：文件读写注入。
 */

import { LOG_RETENTION_DAYS } from '../../shared/logRetention';

export interface AutoUploadState {
  version: 1;
  /** 文件名 → 已成功上传到的字节数。 */
  files: Record<string, number>;
  /** 最近一次成功的例行上报的本地日期（`YYYY-MM-DD`）；空串 = 从未传过。 */
  lastUploadDate: string;
}

export interface CursorFs {
  /** 读文件；不存在返回 null。 */
  readFile(filePath: string): string | null;
  /** 原子写：先写临时文件再改名。 */
  writeFileAtomic(filePath: string, data: string): void;
}

export interface CursorDeps {
  filePath: string;
  fs: CursorFs;
  warn(message: string, err?: unknown): void;
}

const EMPTY: AutoUploadState = { version: 1, files: {}, lastUploadDate: '' };

/** 只认这个形状的文件名——键直接来自盘上的目录列表，不能让它带进任意字符串。 */
const FILE_NAME_RE = /^(?:main|agent)-\d{4}-\d{2}-\d{2}\.(?:log|ndjson)$/;
const DATE_IN_NAME_RE = /(\d{4}-\d{2}-\d{2})/;

function emptyState(): AutoUploadState {
  return { version: 1, files: {}, lastUploadDate: '' };
}

export function normalizeState(raw: unknown): AutoUploadState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const obj = raw as Record<string, unknown>;
  const out = emptyState();
  const files = obj.files;
  if (files && typeof files === 'object' && !Array.isArray(files)) {
    for (const [name, value] of Object.entries(files as Record<string, unknown>)) {
      // 键白名单 + 值必须是有限非负整数：一个手改坏的游标不该让采集从负偏移开始读。
      if (!FILE_NAME_RE.test(name)) continue;
      const offset = typeof value === 'number' ? value : Number.NaN;
      if (!Number.isFinite(offset) || offset < 0) continue;
      out.files[name] = Math.floor(offset);
    }
  }
  if (typeof obj.lastUploadDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.lastUploadDate)) {
    out.lastUploadDate = obj.lastUploadDate;
  }
  return out;
}

/** 删掉保留期之外的条目，免得游标文件随天数无限涨。 */
export function pruneState(state: AutoUploadState, todayKey: string): AutoUploadState {
  const cutoffMs = Date.parse(`${todayKey}T00:00:00`) - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  if (!Number.isFinite(cutoffMs)) return state;
  const files: Record<string, number> = {};
  for (const [name, offset] of Object.entries(state.files)) {
    const match = DATE_IN_NAME_RE.exec(name);
    if (!match) continue;
    const dayMs = Date.parse(`${match[1]}T00:00:00`);
    if (Number.isFinite(dayMs) && dayMs < cutoffMs) continue;
    files[name] = offset;
  }
  return { ...state, files };
}

export class AutoUploadCursor {
  private readonly deps: CursorDeps;
  private state: AutoUploadState | null = null;

  constructor(deps: CursorDeps) {
    this.deps = deps;
  }

  /** 现读盘（跨实例共享 userData，另一个实例可能刚推进过）。 */
  private load(): AutoUploadState {
    if (this.state) return this.state;
    let raw: string | null = null;
    try {
      raw = this.deps.fs.readFile(this.deps.filePath);
    } catch (err) {
      this.deps.warn('log-upload cursor unreadable; treating as empty', err);
      this.state = emptyState();
      return this.state;
    }
    if (raw === null) {
      this.state = emptyState();
      return this.state;
    }
    try {
      this.state = normalizeState(JSON.parse(raw) as unknown);
    } catch (err) {
      this.deps.warn('log-upload cursor is not valid JSON; treating as empty', err);
      this.state = emptyState();
    }
    return this.state;
  }

  /** 各文件已传到的偏移。没记录的按 0（从头读）。 */
  offsets(): Record<string, number> {
    return { ...this.load().files };
  }

  /** 最近一次成功的例行上报日期；空串 = 从未传过。 */
  lastUploadDate(): string {
    return this.load().lastUploadDate;
  }

  /**
   * 记一次成功：把偏移并进去、记下日期、顺手裁掉过期条目并落盘。
   *
   * **只在发送成功之后调用**——失败时游标不动，于是下次重试的窗口里仍包含没传上去的那段。
   */
  markUploaded(offsets: Record<string, number>, dateKey: string): void {
    const current = this.load();
    const merged: Record<string, number> = { ...current.files };
    for (const [name, offset] of Object.entries(offsets)) {
      if (!FILE_NAME_RE.test(name) || !Number.isFinite(offset) || offset < 0) continue;
      // 只前进不后退：另一个实例可能已经把游标推到更后面，回退会让同一段重传。
      const previous = merged[name] ?? 0;
      merged[name] = Math.max(previous, Math.floor(offset));
    }
    this.state = pruneState(
      { version: 1, files: merged, lastUploadDate: dateKey },
      dateKey,
    );
    this.flush();
  }

  private flush(): void {
    if (!this.state) return;
    try {
      this.deps.fs.writeFileAtomic(this.deps.filePath, JSON.stringify(this.state));
    } catch (err) {
      // 落盘失败只影响「下次会不会重传」，不该让上报本身失败。
      this.deps.warn('failed to persist log-upload cursor', err);
    }
  }
}
