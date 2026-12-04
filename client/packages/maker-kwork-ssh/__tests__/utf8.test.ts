/**
 * A capped read is cut on a byte count, so its final character can be half
 * present. Decoding that fragment into a trailing U+FFFD is silent corruption
 * — the caller sees plausible content that is not in the file.
 */

import { describe, expect, it } from 'vitest';

import { trimPartialUtf8Tail } from '../src/utf8.js';

const REPLACEMENT = '\uFFFD';

describe('trimPartialUtf8Tail', () => {
  it('leaves a buffer that ends on a complete character alone', () => {
    const buf = Buffer.from('hello 你好', 'utf8');
    expect(trimPartialUtf8Tail(buf)).toEqual(buf);
  });

  it('leaves an ASCII-only buffer alone', () => {
    const buf = Buffer.from('plain ascii\n', 'utf8');
    expect(trimPartialUtf8Tail(buf)).toEqual(buf);
  });

  it('drops a 3-byte character cut after one byte', () => {
    const buf = Buffer.from('ab中', 'utf8').subarray(0, 3);
    const out = trimPartialUtf8Tail(buf);
    expect(out.toString('utf8')).toBe('ab');
    expect(out.toString('utf8')).not.toContain(REPLACEMENT);
  });

  it('drops a 3-byte character cut after two bytes', () => {
    const buf = Buffer.from('ab中', 'utf8').subarray(0, 4);
    expect(trimPartialUtf8Tail(buf).toString('utf8')).toBe('ab');
  });

  it('drops a 4-byte character cut after one byte', () => {
    // U+1F600, a 4-byte emoji, truncated to its lead byte.
    const buf = Buffer.from('hi😀', 'utf8').subarray(0, 3);
    expect(trimPartialUtf8Tail(buf).toString('utf8')).toBe('hi');
  });

  it('keeps a complete character even when more characters follow in the file', () => {
    // Exactly one whole 3-byte character: nothing to trim.
    const buf = Buffer.from('中', 'utf8');
    expect(trimPartialUtf8Tail(buf).toString('utf8')).toBe('中');
  });

  it('handles an empty buffer', () => {
    expect(trimPartialUtf8Tail(Buffer.alloc(0))).toEqual(Buffer.alloc(0));
  });

  it('does not walk past the 4-byte maximum looking for a lead byte', () => {
    // A lone continuation byte is not a valid sequence start; leaving it is
    // correct — nothing here is a character the cap cut in half.
    const buf = Buffer.from([0x41, 0x80]);
    expect(trimPartialUtf8Tail(buf)).toEqual(buf);
  });
});
