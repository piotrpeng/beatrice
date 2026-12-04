import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { rebaseForkOntoAnchor } from '../src/fork-anchor.js';

const HOST = '11111111-1111-4111-8111-111111111111';
const CWD = '/data/operators/acc/workspaces/demo';

function msg(uuid: string, parentUuid: string | null, type: string, minute: number, extra = {}) {
  return { type, uuid, parentUuid, isSidechain: false, sessionId: HOST, timestamp: `2026-10-22T01:${String(minute).padStart(2, '0')}:00.000Z`, ...extra };
}

/** 两轮对话,第二轮之前压缩过一次:a1 是压缩之前的回复。 */
const COMPACTED = [
  { type: 'mode', sessionId: HOST, mode: 'normal' },
  msg('u1', null, 'user', 1),
  msg('a1', 'u1', 'assistant', 2),
  msg('cb', null, 'system', 3, { subtype: 'compact_boundary', logicalParentUuid: 'a1' }),
  msg('s1', 'cb', 'user', 4),
  msg('u2', 's1', 'user', 5),
  msg('a2', 'u2', 'assistant', 6),
];

function setup(entries: object[]) {
  const root = mkdtempSync(join(tmpdir(), 'fork-anchor-'));
  const dir = join(root, CWD.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir);
  writeFileSync(join(dir, `${HOST}.jsonl`), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return { root, dir };
}

const fork = (anchor: string) => ({
  resume: HOST,
  extraOptions: { includePartialMessages: true, resumeSessionAt: anchor, forkSession: true },
});

describe('rebaseForkOntoAnchor', () => {
  it('slices the host transcript at an anchor that predates compaction and resumes the slice', () => {
    const { root, dir } = setup(COMPACTED);
    const out = rebaseForkOntoAnchor(root, CWD, fork('a1'));

    expect(out.resume).not.toBe(HOST);
    expect(out.extraOptions).toEqual({ includePartialMessages: true });
    const sliced = readFileSync(join(dir, `${out.resume}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(sliced.map((e) => e.uuid)).toEqual([undefined, 'u1', 'a1']);
    expect(sliced.every((e) => e.sessionId === out.resume)).toBe(true);
    // 宿主转录原样不动
    expect(readFileSync(join(dir, `${HOST}.jsonl`), 'utf8').trim().split('\n')).toHaveLength(COMPACTED.length);
  });

  it('leaves the fork to the CLI when the anchor is still on the live chain', () => {
    const { root, dir } = setup(COMPACTED);
    const opts = fork('u2');
    expect(rebaseForkOntoAnchor(root, CWD, opts)).toBe(opts);
    expect(readdirSync(dir)).toEqual([`${HOST}.jsonl`]);
  });

  it('leaves unknown anchors and plain resumes untouched', () => {
    const { root } = setup(COMPACTED);
    const unknown = fork('missing');
    expect(rebaseForkOntoAnchor(root, CWD, unknown)).toBe(unknown);
    const plain = { resume: HOST, extraOptions: { resumeSessionAt: 'a1' } };
    expect(rebaseForkOntoAnchor(root, CWD, plain)).toBe(plain);
  });

  it('finds the host transcript outside the cwd project dir', () => {
    const { root } = setup(COMPACTED);
    const out = rebaseForkOntoAnchor(root, '/somewhere/else', fork('a1'));
    expect(out.resume).not.toBe(HOST);
  });
});
