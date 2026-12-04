export interface PullRequestLink {
  provider: 'github' | 'gitlab';
  host: string;
  owner: string;
  repo: string;
  prNumber: number;
  url: string;
}

export function pullRequestLinkKey(link: PullRequestLink): string {
  return `${link.provider}:${link.host}/${link.owner}/${link.repo}#${link.prNumber}`;
}

/**
 * Recognize full forge URLs, including self-hosted GitLab and nested groups.
 * Canonical links omit subpages, credentials, query strings and fragments.
 */
export function parsePullRequestLink(input: string): PullRequestLink | null {
  if (input.length > 2_048) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const github = url.hostname === 'github.com' || url.hostname === 'www.github.com';
  if (github && url.port) return null;
  const path = url.pathname.match(github
    ? /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/
    : /^\/(.+)\/([^/]+)\/-\/merge_requests\/(\d+)(?:\/|$)/);
  if (!path) return null;
  const names = [...path[1].split('/'), path[2]];
  if (!names.every((name) => /^[A-Za-z0-9_.-]+$/.test(name) && name !== '.' && name !== '..')) return null;
  const prNumber = Number(path[3]);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  const owner = github ? path[1].toLowerCase() : path[1];
  const repo = github ? path[2].replace(/\.git$/i, '').toLowerCase() : path[2];
  if (!repo || repo === '.' || repo === '..') return null;
  const host = github ? 'github.com' : url.host;
  const provider = github ? 'github' : 'gitlab';
  const origin = github ? 'https://github.com' : url.origin;
  const kind = github ? 'pull' : '-/merge_requests';
  return { provider, host, owner, repo, prNumber, url: `${origin}/${owner}/${repo}/${kind}/${prNumber}` };
}
