import { afterEach, describe, expect, it } from 'vitest';

import {
  beginTreeMove,
  decodeTreeMovePayload,
  encodeTreeMovePayload,
  endTreeMove,
  hasTreeMoveType,
  peekTreeMove,
  TREE_MOVE_MIME,
} from '../treeMoveDrag';

afterEach(() => {
  endTreeMove();
});

describe('treeMoveDrag', () => {
  it('round-trips a tree move payload and keeps an active drag handle', () => {
    const payload = { type: 'file' as const, relPath: 'src/a.ts', name: 'a.ts' };
    expect(decodeTreeMovePayload(encodeTreeMovePayload(payload))).toEqual(payload);
    beginTreeMove(payload);
    expect(peekTreeMove()).toEqual(payload);
    expect(hasTreeMoveType([TREE_MOVE_MIME, 'text/plain'])).toBe(true);
    endTreeMove();
    expect(peekTreeMove()).toBeNull();
  });

  it('rejects malformed payloads', () => {
    expect(decodeTreeMovePayload('')).toBeNull();
    expect(decodeTreeMovePayload('{')).toBeNull();
    expect(decodeTreeMovePayload('{"type":"file","relPath":"","name":"a.ts"}')).toBeNull();
  });
});
