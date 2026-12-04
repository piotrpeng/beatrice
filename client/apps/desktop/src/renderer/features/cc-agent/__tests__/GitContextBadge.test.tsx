// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Tooltip } from '@/components/ui/tooltip';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionGitContext } from '@/hooks/useSessionGitContext';

const { gitContextMock } = vi.hoisted(() => ({
  gitContextMock: vi.fn<() => SessionGitContext>(),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key} ${JSON.stringify(params)}` : key,
    }),
  };
});
vi.mock('@/hooks/useSessionGitContext', () => ({
  useSessionGitContext: gitContextMock,
}));

import { GitContextBadge } from '../GitContextBadge';

const dialogueSession = {
  id: 'session-1',
  workingDir: '/Users/me/Kwork/dialogues/abc',
  remoteHostId: null,
} as Session;

afterEach(() => {
  cleanup();
  gitContextMock.mockReset();
  vi.unstubAllGlobals();
});

describe('GitContextBadge', () => {
  it('对话目录不是 git 仓库时,仍显示消息里的 PR 徽标', () => {
    gitContextMock.mockReturnValue({
      head: null,
      branchSource: null,
      prRefs: [
        {
          id: 'ref-1',
          sessionId: 'session-1',
          owner: 'octo',
          repo: 'repo',
          prNumber: 7,
          url: 'https://github.com/octo/repo/pull/7',
          firstSeenAt: 1,
          lastSeenAt: 2,
        },
      ],
      prStatuses: new Map(),
      refreshHead: vi.fn(),
    });

    render(
      <Tooltip.Provider>
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>,
    );

    expect(screen.getByRole('button').textContent).toContain('#7');
    expect(screen.queryByLabelText(/ccAgent\.gitContext\.branchAria/)).toBeNull();
  });

  it('既无分支也无 PR 时不渲染', () => {
    gitContextMock.mockReturnValue({
      head: null,
      branchSource: null,
      prRefs: [],
      prStatuses: new Map(),
      refreshHead: vi.fn(),
    });

    const { container } = render(
      <Tooltip.Provider>
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>,
    );

    expect(container.innerHTML).toBe('');
  });

  it.each(['merged', 'open'] as const)('archives only after both associated links are merged (%s)', async (mrStatus) => {
    const github = { id: 'gh', sessionId: 'session-1', owner: 'example', repo: 'repo', prNumber: 7,
      url: 'https://github.com/example/repo/pull/7', firstSeenAt: 1, lastSeenAt: 2 };
    const gitlab = { ...github, id: 'gl', provider: 'gitlab' as const,
      url: 'https://git.example.test/example/repo/-/merge_requests/7' };
    const getGitLabMrDetails = vi.fn(async () => ({ ok: true, status: mrStatus }));
    vi.stubGlobal('electronAPI', { gitContext: {
      listPrRefs: vi.fn(async () => [github, gitlab]),
      getPrStatuses: vi.fn(async () => [{ ...github, ok: true, status: 'merged' }]),
      getGitLabMrDetails,
    } });
    gitContextMock.mockReturnValue({
      head: null, branchSource: null, prRefs: [github, gitlab], prStatuses: new Map(), refreshHead: vi.fn(),
    });
    const onArchive = vi.fn(async () => {});
    render(<Tooltip.Provider><GitContextBadge session={dialogueSession} onArchive={onArchive} /></Tooltip.Provider>);
    fireEvent.click(screen.getByRole('button', { name: /#7/ }));
    await waitFor(() => expect(getGitLabMrDetails).toHaveBeenCalledOnce());
    const name = 'ccAgent.sidebar.confirmArchive.confirm';
    if (mrStatus === 'open') {
      expect(screen.queryByRole('button', { name })).toBeNull();
    } else {
      fireEvent.click(await screen.findByRole('button', { name }));
      await waitFor(() => expect(onArchive).toHaveBeenCalledOnce());
      expect(getGitLabMrDetails).toHaveBeenCalledTimes(2);
    }
  });
});
