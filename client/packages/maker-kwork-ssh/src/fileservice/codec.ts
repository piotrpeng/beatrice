/**
 * codec — NDJSON line decoder shared by the client and the daemon.
 *
 * Chunk boundaries are unrelated to line boundaries. Buffer input goes through
 * StringDecoder so a multi-byte UTF-8 sequence split across TCP chunks is not
 * turned into U+FFFD (which would still JSON.parse, silently corrupting names
 * and file contents). String input is used as-is — that path is already decoded.
 *
 * A bad line does not break the stream: JSON.parse failures go to onCorruptLine.
 * A stream with no newline is capped at MAX_BUFFER_CHARS and dropped.
 */

import { StringDecoder } from 'node:string_decoder';

export interface NdjsonLineDecoderOptions {
  onCorruptLine?: (line: string, error: Error) => void;
}

/**
 * Max unparsed buffer in characters. A legitimate frame is a 2 MiB readFile
 * payload (JSON-escaped well under 8M chars); 16M leaves headroom. Past that
 * the stream is broken — drop and report.
 */
const MAX_BUFFER_CHARS = 16 * 1024 * 1024;

export class NdjsonLineDecoder {
  private buffer = '';
  private readonly decoder = new StringDecoder('utf8');
  private readonly onCorruptLine?: (line: string, error: Error) => void;

  constructor(opts: NdjsonLineDecoderOptions = {}) {
    this.onCorruptLine = opts.onCorruptLine;
  }

  /** Feed a byte/text chunk; returns completed JSON values (one per line). */
  push(chunk: string | Buffer): unknown[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.buffer += text;
    if (this.buffer.length > MAX_BUFFER_CHARS) {
      const dropped = this.buffer;
      this.buffer = '';
      this.onCorruptLine?.(
        `${dropped.slice(0, 200)}…(${dropped.length} chars)`,
        new Error(`ndjson buffer exceeded ${MAX_BUFFER_CHARS} chars without newline`),
      );
      return [];
    }
    const out: unknown[] = [];
    // Cursor scan (same as anthropic-responses-bridge handler): slice the remaining
    // buffer once per push instead of once per line — the old form was O(n²) for a
    // chunk containing many frames.
    let start = 0;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n', start)) >= 0) {
      const line = this.buffer.slice(start, nl).replace(/\r$/, '');
      start = nl + 1;
      if (line.trim() === '') continue;
      try {
        out.push(JSON.parse(line));
      } catch (err) {
        this.onCorruptLine?.(line, err as Error);
      }
    }
    if (start > 0) this.buffer = this.buffer.slice(start);
    return out;
  }
}

/** Encode one frame as JSON + newline. Shared so neither side emits a raw newline. */
export function encodeNdjsonFrame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}
