/**
 * Read-only Git Graph for git-review.
 *
 * One `git log` of visible refs (HEAD + branches + tags + remotes). The
 * renderer lays out lanes from parents; this module never parses ASCII
 * `--graph` and never loads per-commit diffs.
 */

import { GitRunError, runGit } from './gitRunner.js';
import type { ReviewGitGraphCommit, ReviewGitGraphData, ReviewGitGraphRef, ReviewScope } from './types.js';

export const REVIEW_GIT_GRAPH_PAGE_SIZE = 50;
export const REVIEW_GIT_GRAPH_MAX_COUNT = 200;
const GRAPH_TIMEOUT_MS = 15_000;
const GRAPH_MAX_STDOUT_BYTES = 1024 * 1024;
const GRAPH_FORMAT = '%H%x00%P%x00%an%x00%at%x00%s%x00%D%x1e';

const EMPTY_REPO_MARKERS = [
  'does not have any commits yet',
  'your current branch',
  "ambiguous argument 'head'",
  'bad default revision',
];

export function clampGitGraphWindow(skip: number, maxCount: number): { skip: number; maxCount: number } {
  const safeSkip = Number.isFinite(skip) && skip > 0 ? Math.floor(skip) : 0;
  const requested = Number.isFinite(maxCount) && maxCount > 0 ? Math.floor(maxCount) : REVIEW_GIT_GRAPH_PAGE_SIZE;
  return {
    skip: safeSkip,
    maxCount: Math.min(REVIEW_GIT_GRAPH_MAX_COUNT, requested),
  };
}

export function parseGitGraphDecorations(raw: string): ReviewGitGraphRef[] {
  const refs: ReviewGitGraphRef[] = [];
  const seen = new Set<string>();
  const push = (ref: ReviewGitGraphRef) => {
    const key = `${ref.kind}:${ref.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  for (const part of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    if (part === 'HEAD') {
      push({ kind: 'head', name: 'HEAD' });
      continue;
    }
    const headBranch = /^HEAD -> (.+)$/.exec(part);
    if (headBranch) {
      push({ kind: 'head', name: 'HEAD' });
      push({ kind: 'branch', name: headBranch[1] });
      continue;
    }
    const tag = /^(?:tag: |refs\/tags\/)(.+)$/.exec(part);
    if (tag) {
      push({ kind: 'tag', name: tag[1] });
      continue;
    }
    if (part.startsWith('refs/heads/')) {
      push({ kind: 'branch', name: part.slice('refs/heads/'.length) });
      continue;
    }
    if (part.startsWith('refs/remotes/')) {
      push({ kind: 'remote', name: part.slice('refs/remotes/'.length) });
      continue;
    }
    if (part.includes('/')) {
      push({ kind: 'remote', name: part });
      continue;
    }
    push({ kind: 'branch', name: part });
  }
  return refs;
}

export function parseGitGraphLog(stdout: string): ReviewGitGraphCommit[] {
  const commits: ReviewGitGraphCommit[] = [];
  for (const record of stdout.split('\x1e')) {
    const trimmed = record.replace(/^\n+/, '').trim();
    if (!trimmed) continue;
    const [hash = '', parentsRaw = '', authorName = '', authoredAt = '', subject = '', decorations = ''] = trimmed.split('\0');
    if (!/^[0-9a-f]{40,64}$/i.test(hash)) continue;
    const authoredAtMs = Number.parseInt(authoredAt, 10) * 1000;
    commits.push({
      hash,
      parents: parentsRaw.split(' ').map((item) => item.trim()).filter((item) => /^[0-9a-f]{40,64}$/i.test(item)),
      refs: parseGitGraphDecorations(decorations),
      subject,
      authorName,
      authoredAtMs: Number.isFinite(authoredAtMs) ? authoredAtMs : 0,
    });
  }
  return commits;
}

function isEmptyRepoError(err: GitRunError): boolean {
  const text = `${err.stderr}\n${err.message}`.toLowerCase();
  return EMPTY_REPO_MARKERS.some((marker) => text.includes(marker));
}

function emptyGraph(scope: ReviewScope): ReviewGitGraphData {
  return { scope, commits: [], hasMore: false };
}

export async function readGitGraph(
  scope: ReviewScope,
  skip = 0,
  maxCount = REVIEW_GIT_GRAPH_PAGE_SIZE,
): Promise<ReviewGitGraphData> {
  if (scope.disabledReason || !scope.repoRoot) return emptyGraph(scope);
  const window = clampGitGraphWindow(skip, maxCount);
  try {
    const { stdout } = await runGit(
      [
        'log',
        'HEAD',
        '--branches',
        '--tags',
        '--remotes',
        '--date-order',
        '--topo-order',
        `--skip=${window.skip}`,
        `--max-count=${window.maxCount + 1}`,
        `--format=${GRAPH_FORMAT}`,
      ],
      {
        cwd: scope.repoRoot,
        timeoutMs: GRAPH_TIMEOUT_MS,
        maxStdoutBytes: GRAPH_MAX_STDOUT_BYTES,
      },
    );
    const parsed = parseGitGraphLog(stdout);
    const hasMore = parsed.length > window.maxCount;
    return {
      scope,
      commits: hasMore ? parsed.slice(0, window.maxCount) : parsed,
      hasMore,
    };
  } catch (err) {
    if (err instanceof GitRunError && isEmptyRepoError(err)) return emptyGraph(scope);
    throw err;
  }
}
