/**
 * remote-caps — detect what `stat` dialect a remote host's shell offers, once
 * per (pool, host), so the one-shot read/write commands can embed the right
 * `stat` flags instead of guessing.
 *
 * Why detect at all: `stat -c '%s %Y' file` is GNU coreutils only, `stat -f
 * '%z %m' file` is BSD/macOS only, and a handful of minimal remotes (some
 * containers, busybox images) ship neither. Getting this wrong is not a
 * missing-feature error — the wrong dialect's flags make `stat` print its own
 * usage text into a shell substitution the caller then parses as a size and
 * an mtime. That mtime backs overwrite-protection on the write path, so a
 * garbage-but-numeric-looking answer is worse than a loud failure.
 *
 * One round trip, `/dev/null` as the probe target (always exists, always
 * readable, on every Unix) — same spirit as `grep()`'s `command -v rg` check
 * in remotefs.ts: try the fancy option, fall back, one command either way.
 */

import type { HostEntry } from '../hoststore.js';
import { SshDiagError } from './connect.js';
import type { SshPool } from './pool.js';

export type StatDialect = 'gnu' | 'bsd' | 'none';

export interface RemoteCaps {
  statDialect: StatDialect;
}

/**
 * `[ -n "$o" ]` guards against a `stat` that exists but rejects the flag and
 * still exits 0 with empty output — seen on a couple of embedded busybox
 * builds. Without the guard that reads as a false "GNU works".
 */
const PROBE_CMD =
  `if o=$(stat -c '%s %Y' /dev/null 2>/dev/null) && [ -n "$o" ]; then printf 'GNU %s\\n' "$o"; ` +
  `elif o=$(stat -f '%z %m' /dev/null 2>/dev/null) && [ -n "$o" ]; then printf 'BSD %s\\n' "$o"; ` +
  `else printf 'NONE\\n'; fi`;

/** Per-pool, per-host cache of in-flight/settled probes. */
const cache = new WeakMap<SshPool, Map<string, Promise<RemoteCaps>>>();

/**
 * Keying on `host.id` alone would keep serving a stale dialect after
 * `ssh_host_update` repoints the same id at a different box (e.g. reimaged
 * from BSD to GNU) — the id survives the update, so the old probe result
 * would too. Folding host/port into the key makes that a cache miss instead:
 * a repointed id naturally probes fresh, with no explicit invalidation step.
 */
function cacheKey(host: HostEntry): string {
  return `${host.id}\u0000${host.host}\u0000${host.port}`;
}

async function probe(pool: SshPool, host: HostEntry): Promise<RemoteCaps> {
  const run = await pool.runInternal(host, PROBE_CMD);
  const firstLine = (run.stdout.split('\n')[0] ?? '').trim();
  if (firstLine.startsWith('GNU')) return { statDialect: 'gnu' };
  if (firstLine.startsWith('BSD')) return { statDialect: 'bsd' };
  if (firstLine.startsWith('NONE')) return { statDialect: 'none' };
  // Loud on purpose: a caller that silently defaulted here would trust a
  // fabricated size/mtime on the very next write.
  throw new SshDiagError(
    'INTERNAL',
    `could not detect remote stat dialect on ${host.id}: unexpected probe output ${JSON.stringify(firstLine)}`,
  );
}

/** Probe once per (pool, host id + host + port), cached for the pool's lifetime. */
export async function getRemoteCaps(pool: SshPool, host: HostEntry): Promise<RemoteCaps> {
  let byHost = cache.get(pool);
  if (!byHost) {
    byHost = new Map();
    cache.set(pool, byHost);
  }
  // `const` so the rejection handler below keeps the narrowed (non-optional)
  // type — `byHost` itself is a closure-captured `let` and TS won't narrow
  // that across a function boundary.
  const map = byHost;
  const key = cacheKey(host);

  const cached = map.get(key);
  if (cached) return cached;

  // Cache the in-flight promise, not just the resolved value: two callers
  // racing before the first probe lands must still dedupe onto one `pool.run`.
  const probing = probe(pool, host).catch((err) => {
    // Never cache a permanent failure — a probe that failed because the host
    // was mid-reconnect deserves a real retry on the next call, not a
    // detection frozen as broken forever.
    map.delete(key);
    throw err;
  });
  map.set(key, probing);
  return probing;
}

/**
 * Shell fragment that, when captured via `$(...)`, prints "<size> <mtime>"
 * (space-separated decimal integers, no trailing newline needed) for the
 * path expression `pathExpr` — a caller-supplied, already-shell-safe
 * expression such as `"$f"`, not a raw path this function needs to quote.
 * Exits non-zero / prints nothing parseable if the stat fails.
 */
export function statSizeMtimeCmd(caps: RemoteCaps, pathExpr: string): string {
  if (caps.statDialect === 'gnu') return `stat -c '%s %Y' -- ${pathExpr}`;
  if (caps.statDialect === 'bsd') return `stat -f '%z %m' -- ${pathExpr}`;
  // ponytail: a BSD/macOS box with no `stat` at all is essentially
  // unreachable in practice (every real BSD ships one), so this branch only
  // really serves GNU/busybox minimal images. `wc -c` is POSIX-portable for
  // size, but there is no portable one-line mtime primitive without `stat` —
  // GNU `date -r file` reads the file's own mtime, while BSD/macOS `date -r`
  // takes a *numeric* epoch, not a file, so the two are NOT interchangeable
  // (verified — do not "fix" this by calling `date -r` unconditionally and
  // assuming it's portable, it isn't). We still attempt `date -r` because on
  // the GNU/busybox boxes that actually reach this branch it usually works,
  // and validate the result is purely numeric before trusting it; a
  // non-numeric or empty result fails loudly (exit 1) instead of handing the
  // caller a silent 0. Upgrade path if this ever actually bites a real host:
  // probe `date -r`'s own semantics explicitly, or shell out to
  // `perl`/`python3` for a real stat.
  return `sz=$(wc -c < ${pathExpr} 2>/dev/null) && mt=$(date -r ${pathExpr} +%s 2>/dev/null) && case "$mt" in ''|*[!0-9]*) exit 1;; esac && printf '%s %s' "$sz" "$mt"`;
}
