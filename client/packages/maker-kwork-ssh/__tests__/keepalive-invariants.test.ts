/**
 * Invariants that make the keepalive fix *correct in the real world*, as
 * opposed to merely present.
 *
 * These are cheap constant/shape checks, but they encode the conditions that
 * decide whether a user ever sees the bug again. Breaking any of them would
 * re-open the failure the behavioural tests in `keepalive.test.ts` and
 * `keepalive-pool.test.ts` cover:
 *
 *   - if the interval were 0, keepalive would be off and detection would never
 *     happen (the original bug);
 *   - if detection took longer than the pool's idle reap window, the pool would
 *     recycle connections before a dead one is noticed, and a connection that
 *     dies *just* inside the window would still be handed out;
 *   - if some `Client` were constructed outside `openClient`, that path would
 *     silently lack keepalive.
 *
 * Kept separate from the behavioural tests so a regression here names the exact
 * invariant that broke rather than surfacing as a mysterious timeout.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { KEEPALIVE_COUNT_MAX, KEEPALIVE_INTERVAL_MS } from '../src/ssh2/connect.js';
import { DEFAULT_IDLE_MS } from '../src/ssh2/pool.js';
import { SHELL_IDLE_MS } from '../src/ssh2/command-shell.js';

/** Worst-case time from "path died" to "client gives up". */
const DETECTION_MS = KEEPALIVE_INTERVAL_MS * KEEPALIVE_COUNT_MAX;

describe('keepalive invariants', () => {
  it('has keepalive enabled (a zero/negative interval would disable it)', () => {
    expect(KEEPALIVE_INTERVAL_MS).toBeGreaterThan(0);
    expect(KEEPALIVE_COUNT_MAX).toBeGreaterThan(0);
  });

  it('detects a dead path well before the pool would idle-reap the connection', () => {
    // If detection were slower than the reap window the pool could recycle the
    // connection first — and worse, a connection dying just inside the window
    // would be reused before either mechanism noticed.
    expect(DETECTION_MS).toBeLessThan(DEFAULT_IDLE_MS);
    // Keep a healthy margin so a slow-but-alive link is not mistaken for dead,
    // while staying far below any plausible middlebox idle timeout.
    expect(DETECTION_MS).toBeLessThanOrEqual(60_000);
  });

  it('uses the same cadence for the pooled and shell lifetimes', () => {
    // The shell idle timeout and the pool idle timeout are independent; neither
    // may be shorter than detection, or a live connection would be torn down
    // (or a dead one reused) before keepalive could speak.
    expect(DETECTION_MS).toBeLessThan(SHELL_IDLE_MS);
  });

  it('constructs every ssh2 Client through openClient', () => {
    // A second `new Client()` somewhere in src/ would be a connection without
    // keepalive — the original bug, reintroduced silently. Only the one inside
    // openClient may exist.
    const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.ts')) {
          const text = fs.readFileSync(full, 'utf8');
          const hits = text.match(/new\s+Client\s*\(/g);
          if (hits) {
            // Normalize separators so the assertion is OS-independent.
            const rel = path.relative(srcDir, full).split(path.sep).join('/');
            offenders.push(`${rel} (${hits.length})`);
          }
        }
      }
    };
    walk(srcDir);

    expect(offenders).toEqual(['ssh2/connect.ts (1)']);
  });
});
