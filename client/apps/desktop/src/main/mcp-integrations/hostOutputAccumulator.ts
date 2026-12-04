/**
 * hostOutputAccumulator —— host 命令输出的 8 MiB 增量 accumulator（E8）。
 *
 * resident（host-shell.ts）与 oneshot（host-exec.ts runHostCommand）共用：两边
 * 的病根一样 —— chunk 只进不出攒数组、结束时一次 Buffer.concat（峰值 ≈ 输出总量），
 * 哨兵查找每次都在 concat 出来的整段上 indexOf（O(n²)）。替换成这里的增量形态：
 *
 * - **未超限**：字节原样收齐，结果与旧行为逐字节一致（解码仍由消费端的
 *   decodeOutputBuffer 做，本类只在字节层工作）。
 * - **超限**：内存不再随输出涨 —— 只保留 head 窗口与 tail 窗口，中间字节直接
 *   丢弃，中间插一行省略标记。push 继续排空到命令结束（冻结决策：不终止进程），
 *   结果带 truncated 标记。选 head+tail 而不是全丢：命令结尾（报错最常在的地方）
 *   与开头（首个报错行）都是模型接下来要用的东西。消费端形状
 *   {stdout, stderr, exitCode, truncated} 不变。
 * - **UTF-8**：head/tail 窗口的切点对齐到字符边界（丢弃窗口边缘的半个字符），
 *   不产生 U+FFFD。跨 chunk 的多字节序列在未超限路径随整段字节原样保留。
 * - **哨兵查找**（MarkerFramer）：KMP 增量匹配 —— 每 chunk 只扫新字节，只保留
 *   「可能是 marker 前缀 + 一个待定换行」的小缓冲，不再整段 concat。语义与旧
 *   findMarker 逐项对齐：body 为哨兵之前的字节、哨兵前紧邻的 '\n'（我们自己加的
 *   分隔）不算输出、stdout 哨兵后跟退出码行、哨兵行之后的字节全部丢弃。
 */

/** host 命令输出上限（冻结决策 E8）：8 MiB。 */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** 省略标记，插在 head 与 tail 之间。 */
const OMITTED_NOTE = '\n...[output truncated]...\n';

/** head/tail 各自的窗口上限。cap 再大，窗口也不再跟涨。 */
const MAX_WINDOW_BYTES = 512 * 1024;

/**
 * 窗口边缘的 UTF-8 修剪：去掉尾部不完整的多字节序列与头部失配的 continuation
 * 字节，让窗口两端都落在字符边界上。ASCII 原样通过。
 */
function utf8TrimWindow(buf: Buffer): Buffer {
  let end = buf.length;
  for (let i = end - 1; i >= 0 && i >= end - 4; i -= 1) {
    const b = buf[i] as number;
    if (b < 0x80) break; // ASCII：尾部边界干净
    if ((b & 0xc0) === 0x80) continue; // continuation，往前找 lead byte
    // lead byte：这个序列若被窗口切断就整字符丢弃
    const expect = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
    if (end - i < expect) end = i;
    break;
  }
  let start = 0;
  while (start < end && ((buf[start] as number) & 0xc0) === 0x80) start += 1;
  return buf.subarray(start, end);
}

export interface AccumulatedResult {
  /** 保留的字节（未超限 = 全量；超限 = head + 省略标记 + tail，字符边界对齐）。 */
  text: Buffer;
  /** 收到的总字节数（含被丢弃的中间部分）。 */
  bytes: number;
  truncated: boolean;
}

export class HostOutputAccumulator {
  private readonly capBytes: number;
  private readonly windowBytes: number;
  private total = 0;
  /** 未超限阶段的完整收集；溢出时一次折算成 head/tail 窗口。 */
  private whole: Buffer[] = [];
  /** 溢出后的 head 窗口（流的最初 windowBytes 字节）。 */
  private head: Buffer = Buffer.alloc(0);
  /** 溢出后的 tail 窗口（最近 windowBytes 字节）。 */
  private tail: Buffer = Buffer.alloc(0);
  private overflowed = false;

  constructor(capBytes: number = MAX_OUTPUT_BYTES) {
    this.capBytes = capBytes;
    this.windowBytes = Math.min(Math.max(1, Math.floor(capBytes / 2)), MAX_WINDOW_BYTES);
  }

  /**
   * 喂一个 chunk。大 chunk 先按窗口切片再进状态机，任何时刻内存占用都与 cap
   * 同级，与单个 chunk 或总输出量无关。
   */
  push(chunk: Buffer): void {
    for (let i = 0; i < chunk.length; i += this.windowBytes) {
      this.absorb(chunk.subarray(i, Math.min(i + this.windowBytes, chunk.length)));
    }
  }

  private absorb(slice: Buffer): void {
    if (slice.length === 0) return;
    this.total += slice.length;
    if (!this.overflowed) {
      this.whole.push(slice);
      if (this.total > this.capBytes) this.spill();
      return;
    }
    this.appendToTail(slice);
  }

  /** 溢出折算：head 取流的最初窗口，tail 取溢出时刻的最后窗口。 */
  private spill(): void {
    this.overflowed = true;
    // whole ≤ cap + window（溢出即折算），一次有界 concat。
    const all = Buffer.concat(this.whole);
    this.whole = [];
    this.head = Buffer.from(all.subarray(0, Math.min(this.windowBytes, all.length)));
    this.tail = Buffer.from(
      all.subarray(Math.max(0, all.length - this.windowBytes)),
    );
  }

  private appendToTail(slice: Buffer): void {
    if (slice.length >= this.windowBytes) {
      this.tail = Buffer.from(slice.subarray(slice.length - this.windowBytes));
      return;
    }
    const merged = Buffer.concat([this.tail, slice]);
    this.tail = Buffer.from(
      merged.length > this.windowBytes ? merged.subarray(merged.length - this.windowBytes) : merged,
    );
  }

  result(): AccumulatedResult {
    if (!this.overflowed) {
      return { text: Buffer.concat(this.whole), bytes: this.total, truncated: false };
    }
    return {
      text: Buffer.concat([
        utf8TrimWindow(this.head),
        Buffer.from(OMITTED_NOTE, 'utf8'),
        utf8TrimWindow(this.tail),
      ]),
      bytes: this.total,
      truncated: true,
    };
  }
}

type FramerState = 'collecting' | 'exit-code' | 'done';

/**
 * 增量哨兵框架。stdout（withExitCode=true）与 stderr 各建一个实例。每 chunk 只
 * 扫新字节；hold 缓冲最多 marker.length + 1 字节（候选前缀 + 一个待定换行）。
 *
 * 换行待定：输出通常以 '\n' 结尾，而我们自己的分隔也是一个 '\n' —— 哨兵前紧邻
 * 的那个 '\n' 属于分隔不算输出（旧 findMarker 的 `at - 1` 语义）。所以单个 '\n'
 * 先扣住，等下一个字节确认它不是分隔再进 body。
 */
export class MarkerFramer {
  /** 哨兵命中且退出码（stdout 侧）已收全。 */
  resolved = false;
  exitCode: number | null = null;

  private readonly marker: Buffer;
  private readonly withExitCode: boolean;
  private readonly onBody: (chunk: Buffer) => void;
  private readonly prefix: Int32Array;
  private state: FramerState = 'collecting';
  /** 已匹配 marker 的前缀长度。 */
  private matched = 0;
  /** 待定字节： lone '\n' + marker 候选前缀，≤ marker.length + 1。 */
  private hold: number[] = [];
  /** 退出码数字收集（EXIT 态，有界）。 */
  private digits: number[] = [];
  private static readonly MAX_DIGITS = 16;

  constructor(
    marker: Buffer,
    opts: { withExitCode: boolean; onBody: (chunk: Buffer) => void },
  ) {
    this.marker = marker;
    this.withExitCode = opts.withExitCode;
    this.onBody = opts.onBody;
    this.prefix = new Int32Array(marker.length);
    let k = 0;
    for (let i = 1; i < marker.length; i += 1) {
      while (k > 0 && marker[i] !== marker[k]) k = this.prefix[k - 1] as number;
      if (marker[i] === marker[k]) k += 1;
      this.prefix[i] = k;
    }
  }

  push(chunk: Buffer): void {
    let runStart = 0;
    const n = chunk.length;
    let i = 0;
    while (i < n) {
      if (this.state === 'done') return; // 哨兵行之后的字节全部丢弃
      const b = chunk[i] as number;

      if (this.state === 'exit-code') {
        if (b === 0x0a) {
          const text = String.fromCharCode(...this.digits).trim();
          const parsed = text.length > 0 ? Number.parseInt(text, 10) : null;
          this.exitCode = parsed !== null && Number.isFinite(parsed) ? parsed : null;
          this.resolved = true;
          this.state = 'done';
        } else {
          this.digits.push(b);
          if (this.digits.length > MarkerFramer.MAX_DIGITS) {
            // 退出码行没有换行就来了垃圾：按解析失败收口，不再无限收集。
            this.exitCode = null;
            this.resolved = true;
            this.state = 'done';
          }
        }
        i += 1;
        continue;
      }

      // collecting：KMP 前缀回退（仅当正在候选中）
      while (this.matched > 0 && b !== (this.marker[this.matched] as number)) {
        this.matched = this.prefix[this.matched - 1] as number;
      }

      if (b === (this.marker[this.matched] as number)) {
        // 候选字节。若是新候选的开头，先把前面的普通 run 交给消费端。
        if (this.matched === 0 && runStart < i) {
          this.emit(chunk.subarray(runStart, i));
        }
        this.matched += 1;
        this.hold.push(b);
        runStart = i + 1;
        if (this.matched === this.marker.length) {
          // 命中：扣掉 marker 本体，再扣掉紧邻的分隔 '\n'，剩余（若有）进 body。
          this.hold.length -= this.marker.length;
          if (this.hold.length > 0 && (this.hold[this.hold.length - 1] as number) === 0x0a) {
            this.hold.pop();
          }
          if (this.hold.length > 0) this.emit(Buffer.from(this.hold));
          this.hold = [];
          this.matched = 0;
          if (this.withExitCode) {
            this.state = 'exit-code';
            this.digits = [];
          } else {
            this.resolved = true;
            this.state = 'done';
          }
        }
        i += 1;
        continue;
      }

      // 失配：回退后 matched 必为 0，hold 里的字节全部确认为普通输出。
      if (this.hold.length > 0) {
        this.emit(Buffer.from(this.hold));
        this.hold = [];
      }
      if (b === 0x0a) {
        // 待定换行：可能是分隔，等下一个字节确认。
        if (runStart < i) this.emit(chunk.subarray(runStart, i));
        this.hold.push(b);
        runStart = i + 1;
      }
      // 其余普通字节并入 run（runStart 不动）。
      i += 1;
    }
    // chunk 收尾：把仍未被 hold 扣住的普通 run 交给消费端。
    if (this.state === 'collecting' && runStart < n) {
      this.emit(chunk.subarray(runStart, n));
    }
  }

  private emit(buf: Buffer): void {
    if (buf.length > 0) this.onBody(buf);
  }
}
