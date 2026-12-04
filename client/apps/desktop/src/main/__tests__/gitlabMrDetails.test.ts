import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePullRequestLink } from '../../shared/pullRequestLink';

const run = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: run }),
}));

import { getGitLabMrDetails } from '../git-context/gitlabMrDetails';

afterEach(() => {
  run.mockReset();
  vi.unstubAllEnvs();
});

describe('GitLab MR details origin', () => {
  it('uses the login for the selected host and sends it only to the exact HTTPS origin', async () => {
    const link = parsePullRequestLink('https://forge.example.test:8443/group/repo/-/merge_requests/17')!;
    vi.stubEnv('GITLAB_TOKEN', 'unrelated-fixture-token');
    run.mockResolvedValue({ stdout: 'selected-fixture-token\n' });
    const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: { project: { mergeRequest: {
        state: 'opened', draft: false, title: 'Draft report', sourceBranch: 'report',
        resolvableDiscussionsCount: 3, resolvedDiscussionsCount: 1,
      } } },
    })));
    expect(await getGitLabMrDetails(link, request)).toMatchObject({
      ok: true, status: 'open', title: 'Draft report', unresolvedCount: 2, htmlUrl: link.url,
    });
    expect(run).toHaveBeenCalledWith('glab', ['config', 'get', 'token', '--host', link.host], expect.anything());
    expect(run.mock.calls[0][2].env).not.toHaveProperty('GITLAB_TOKEN');
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('https://forge.example.test:8443/api/graphql', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer selected-fixture-token' }),
    }));
  });

  it('rejects a link whose origin disagrees with the selected login before reading credentials', async () => {
    const link = parsePullRequestLink('https://forge.example.test/group/repo/-/merge_requests/17')!;
    const request = vi.fn();
    expect(await getGitLabMrDetails({ ...link, host: 'other.example.test' }, request)).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});
