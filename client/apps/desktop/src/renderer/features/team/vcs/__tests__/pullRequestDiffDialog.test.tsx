// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));

import { teamQueryClient } from '../../query/client';
import { PullRequestDiffDialog } from '../PullRequestDiffDialog';
import type { TeamPullRequest } from '../types';

const PR = { id: 'pr1', number: 21, title: 'acc diff', html_url: 'https://g/x/-/merge_requests/21', head_sha: 'a' } as TeamPullRequest;

afterEach(() => {
  cleanup();
  teamQueryClient.clear();
  api.get.mockReset();
});

describe('PullRequestDiffDialog', () => {
  it('fetches the MR diff for this issue and lists the changed files', async () => {
    api.get.mockResolvedValue({
      files: [{ old_path: 'acc.py', new_path: 'acc.py', status: 'modified', diff: '@@ -1 +1 @@\n-old\n+new\n', too_large: false }],
      truncated: true,
      web_url: PR.html_url,
    });
    render(<PullRequestDiffDialog issueId="i1" pr={PR} open onOpenChange={() => {}} />);
    expect(await screen.findAllByText('acc.py')).not.toHaveLength(0);
    expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1/pull-requests/pr1/diff');
    expect(screen.getByText('diff.truncated')).toBeTruthy();
    expect(screen.getByText('diff.openInGitlab')).toBeTruthy();
  });

  it('shows the GitLab link even when the diff is complete, and opens web_url with it', async () => {
    const openExternal = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = { openExternal };
    api.get.mockResolvedValue({
      files: [{ old_path: 'acc.py', new_path: 'acc.py', status: 'modified', diff: '@@ -1 +1 @@\n-old\n+new\n', too_large: false }],
      truncated: false,
      web_url: PR.html_url,
    });
    render(<PullRequestDiffDialog issueId="i1" pr={PR} open onOpenChange={() => {}} />);
    expect(await screen.findAllByText('acc.py')).not.toHaveLength(0);
    expect(screen.queryByText('diff.truncated')).toBeNull();
    fireEvent.click(screen.getByText('diff.openInGitlab').closest('button') as HTMLButtonElement);
    expect(openExternal).toHaveBeenCalledWith(PR.html_url);
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('does not fetch while closed', () => {
    render(<PullRequestDiffDialog issueId="i1" pr={PR} open={false} onOpenChange={() => {}} />);
    expect(api.get).not.toHaveBeenCalled();
  });
});
