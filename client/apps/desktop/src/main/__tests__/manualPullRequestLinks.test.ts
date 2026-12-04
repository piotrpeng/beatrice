import { describe, expect, it } from 'vitest';
import { parsePullRequestLink, pullRequestLinkKey } from '../../shared/pullRequestLink';

describe('manual PR and MR links', () => {
  it('normalizes a nested self-hosted MR without exposing the query or fragment', () => {
    const link = parsePullRequestLink('https://gitlab.example.test/platform/tools/portal/-/merge_requests/42/diffs?search=x#note-5');
    expect(link).toEqual({
      provider: 'gitlab', host: 'gitlab.example.test', owner: 'platform/tools', repo: 'portal',
      prNumber: 42, url: 'https://gitlab.example.test/platform/tools/portal/-/merge_requests/42',
    });
    const secure = parsePullRequestLink('https://gitlab.example.test/platform/tools/portal/-/merge_requests/42');
    expect(pullRequestLinkKey(link!)).toBe(pullRequestLinkKey(secure!));
  });

  it.each([
    'https://github.com.evil.test/org/repo/pull/12',
    'https://user:password@forge.test/org/repo/-/merge_requests/1',
    'https://forge.test/org/encoded%2Frepo/-/merge_requests/1',
    'https://forge.test/org/repo/-/merge_requests/0',
    'http://forge.test/org/repo/-/merge_requests/12',
    'file:///org/repo/-/merge_requests/12',
  ])('rejects an invalid or non-PR URL: %s', (url) => {
    expect(parsePullRequestLink(url)).toBeNull();
  });
});
