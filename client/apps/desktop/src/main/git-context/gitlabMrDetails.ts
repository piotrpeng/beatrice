import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PullRequestLink } from '../../shared/pullRequestLink.js';
import type { PrStatusKind, PrStatusResult } from './prStatusService.js';

const run = promisify(execFile);
const hostEnvironment = new Set([
  'path', 'home', 'userprofile', 'appdata', 'localappdata', 'systemroot', 'windir', 'tmp', 'temp',
  'xdg_config_home',
]);
const mrQuery = `query MrStatus($path: ID!, $iid: String!) {
  project(fullPath: $path) {
    mergeRequest(iid: $iid) {
      state draft title sourceBranch resolvableDiscussionsCount resolvedDiscussionsCount
    }
  }
}`;

export async function getGitLabMrDetails(link: PullRequestLink, fetchImpl: typeof fetch): Promise<PrStatusResult> {
  const base = { owner: link.owner, repo: link.repo, prNumber: link.prNumber };
  try {
    const origin = new URL(link.url).origin;
    if (link.provider !== 'gitlab' || origin !== `https://${link.host}`) {
      return { ok: false, ...base, reason: 'fetch-failed' };
    }
    // Query the configured host login, then send it to the link's exact origin.
    // glab's API host and protocol settings must not choose the request destination.
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => hostEnvironment.has(key.toLowerCase())));
    const { stdout } = await run('glab', [
      'config', 'get', 'token', '--host', link.host,
    ], { env, windowsHide: true, timeout: 3_000, maxBuffer: 16 * 1024 });
    const token = stdout.trim();
    if (!token || /\s/.test(token)) return { ok: false, ...base, reason: 'no-token' };
    const response = await fetchImpl(`${origin}/api/graphql`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: mrQuery,
        variables: { path: `${link.owner}/${link.repo}`, iid: String(link.prNumber) },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 401 || response.status === 403) return { ok: false, ...base, reason: 'no-token' };
    if (response.status === 404) return { ok: false, ...base, reason: 'not-found' };
    if (!response.ok) return { ok: false, ...base, reason: 'fetch-failed' };
    const payload = await response.json() as {
      errors?: unknown[];
      data?: { project?: { mergeRequest?: {
        title?: unknown; state?: unknown; draft?: unknown; sourceBranch?: unknown;
        resolvableDiscussionsCount?: number; resolvedDiscussionsCount?: number;
      } } };
    };
    if (payload.errors?.length) return { ok: false, ...base, reason: 'fetch-failed' };
    const item = payload.data?.project?.mergeRequest;
    if (!item) return { ok: false, ...base, reason: 'not-found' };
    const status: PrStatusKind | undefined = item.state === 'merged' ? 'merged'
      : item.state === 'closed' || item.state === 'locked' ? 'closed'
      : item.state === 'opened' ? (item.draft === true ? 'draft' : 'open') : undefined;
    if (!status || typeof item.title !== 'string') return { ok: false, ...base, reason: 'fetch-failed' };
    const total = item.resolvableDiscussionsCount;
    const resolved = item.resolvedDiscussionsCount;
    return {
      ok: true, ...base, status, title: item.title.slice(0, 240), htmlUrl: link.url,
      branch: typeof item.sourceBranch === 'string' ? item.sourceBranch : '',
      unresolvedCount:
        total !== undefined && resolved !== undefined &&
        Number.isSafeInteger(total) && Number.isSafeInteger(resolved) &&
        total >= resolved && resolved >= 0 ? total - resolved : null,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { ok: false, ...base, reason: code === 'ENOENT' ? 'no-token' : 'fetch-failed' };
  }
}
