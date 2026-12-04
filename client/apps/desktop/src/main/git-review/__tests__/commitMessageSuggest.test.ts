import { beforeEach, describe, expect, it, vi } from 'vitest';

const runGitMock = vi.hoisted(() => vi.fn());
vi.mock('../gitRunner.js', () => ({ runGit: runGitMock }));

import type { CommitMessageSuggestDeps } from '../commitMessageSuggest';
import {
  buildCommitMessagePrompt,
  omitSensitiveCommitDiff,
  readCommitMessageContext,
  sanitizeCommitMessage,
  suggestCommitMessage,
} from '../commitMessageSuggest';
import type { ReviewScope } from '../types';

function scope(patch: Partial<ReviewScope> = {}): ReviewScope {
  return {
    sessionId: 's1',
    workdir: '/repo',
    worktreePath: '/repo',
    workingDir: '/repo',
    repoRoot: '/repo',
    branch: 'main',
    headOid: null,
    isDetached: false,
    isUnborn: false,
    source: 'worktree',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
    ...patch,
  };
}

function deps(overrides: Partial<CommitMessageSuggestDeps> = {}): CommitMessageSuggestDeps {
  return {
    oneShotLocal: vi.fn().mockResolvedValue('feat(a): 本地'),
    oneShotAwb: vi.fn().mockResolvedValue('feat(a): 服务端'),
    ...overrides,
  };
}

beforeEach(() => {
  runGitMock.mockReset();
  runGitMock.mockImplementation(async (args: string[]) => ({
    stdout: args.includes('--stat') ? ' src/a.ts | 2 +-\n' : 'diff --git a/src/a.ts\n+one\n',
    stderr: '',
    exitCode: 0,
  }));
});

describe('commit message context', () => {
  it('reads only the index by default and adds the worktree when asked', async () => {
    await readCommitMessageContext('/repo', false);
    const staged = runGitMock.mock.calls.map(([args]) => args);
    expect(staged.every((args: string[]) => args.includes('--cached'))).toBe(true);

    runGitMock.mockClear();
    await readCommitMessageContext('/repo', true);
    const both = runGitMock.mock.calls.map(([args]) => args);
    expect(both.some((args: string[]) => !args.includes('--cached'))).toBe(true);
  });

  it('forces external diff helpers off', async () => {
    await readCommitMessageContext('/repo', false);
    for (const [args] of runGitMock.mock.calls) {
      expect(args).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv']));
    }
  });

  it('redacts secrets before the diff can leave the process', async () => {
    runGitMock.mockImplementation(async () => ({
      stdout: '+const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"\n',
      stderr: '',
      exitCode: 0,
    }));
    const context = await readCommitMessageContext('/repo', false);
    expect(context.diff).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(context.diff).toContain('[REDACTED');
  });

  it('omits .ssh / .env bodies from a mixed unified diff', () => {
    const mixed = [
      'diff --git a/.ssh/config b/.ssh/config',
      '--- a/.ssh/config',
      '+++ b/.ssh/config',
      '@@ -1 +1 @@',
      '+IdentityFile ~/.ssh/id_rsa',
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '+new',
    ].join('\n');
    const omitted = omitSensitiveCommitDiff(mixed);
    expect(omitted).not.toContain('IdentityFile');
    expect(omitted).toContain('[omitted: sensitive path]');
    expect(omitted).toContain('+new');
  });

  it('replaces .ssh / .env file bodies so they never reach the model', async () => {
    const mixed = [
      'diff --git a/.ssh/config b/.ssh/config',
      'index 1111111..2222222 100644',
      '--- a/.ssh/config',
      '+++ b/.ssh/config',
      '@@ -1 +1 @@',
      '-Host github.com',
      '+Host github.com\n IdentityFile ~/.ssh/id_rsa',
      'diff --git a/.env b/.env',
      'index 3333333..4444444 100644',
      '--- a/.env',
      '+++ b/.env',
      '@@ -1 +1 @@',
      '-SECRET=super-secret-value',
      '+SECRET=another-secret-value',
      'diff --git a/src/a.ts b/src/a.ts',
      'index 5555555..6666666 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n');
    runGitMock.mockImplementation(async (args: string[]) => ({
      stdout: args.includes('--stat')
        ? ' .ssh/config | 2 +-\n .env | 2 +-\n src/a.ts | 1 +\n'
        : mixed,
      stderr: '',
      exitCode: 0,
    }));
    const context = await readCommitMessageContext('/repo', false);
    expect(context.diff).not.toContain('IdentityFile');
    expect(context.diff).not.toContain('super-secret-value');
    expect(context.diff).not.toContain('another-secret-value');
    expect(context.diff).toContain('[omitted: sensitive path]');
    expect(context.diff).toContain('src/a.ts');
    expect(context.diff).toContain('+new');
  });

  it('truncates an oversized diff instead of sending all of it', async () => {
    runGitMock.mockImplementation(async () => ({
      stdout: 'x'.repeat(50_000),
      stderr: '',
      exitCode: 0,
    }));
    const context = await readCommitMessageContext('/repo', false);
    expect(context.diff.length).toBeLessThan(7_000);
    expect(context.diff).toContain('[truncated]');
  });
});

describe('commit message prompt', () => {
  it('carries the UI language and the diff context', () => {
    const prompt = buildCommitMessagePrompt({ stat: 'a | 1 +', diff: '+one' }, 'zh-CN');
    expect(prompt).toContain('zh-CN');
    expect(prompt).toContain('a | 1 +');
    expect(prompt).toContain('+one');
  });
});

describe('sanitizeCommitMessage', () => {
  it('unwraps a fenced block', () => {
    expect(sanitizeCommitMessage('```\nfix(a): 修一处\n```')).toBe('fix(a): 修一处');
  });

  it('drops a label preamble and surrounding quotes', () => {
    expect(sanitizeCommitMessage('Commit message: "fix(a): 修一处"')).toBe('fix(a): 修一处');
    expect(sanitizeCommitMessage('提交信息：fix(a): 修一处')).toBe('fix(a): 修一处');
  });

  it('keeps a subject plus body', () => {
    expect(sanitizeCommitMessage('feat(a): 加一项\n\n- 细节一\n- 细节二')).toBe(
      'feat(a): 加一项\n\n- 细节一\n- 细节二',
    );
  });
});

describe('suggestCommitMessage routing', () => {
  const base = {
    sessionId: 's1',
    agentKind: 'claude-code' as const,
    includeUnstaged: false,
    language: 'zh-CN',
  };

  it('uses the Server one-shot for AWB sessions', async () => {
    const d = deps();
    const message = await suggestCommitMessage(
      { ...base, scope: scope({ source: 'remote', remoteKind: 'awb' }) },
      d,
    );
    expect(message).toBe('feat(a): 服务端');
    expect(d.oneShotAwb).toHaveBeenCalled();
    expect(d.oneShotLocal).not.toHaveBeenCalled();
  });

  it('uses the session provider for local sessions', async () => {
    const d = deps();
    const message = await suggestCommitMessage({ ...base, scope: scope() }, d);
    expect(message).toBe('feat(a): 本地');
    expect(d.oneShotLocal).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's1', agentKind: 'claude-code' }),
    );
    expect(d.oneShotAwb).not.toHaveBeenCalled();
  });

  it('returns null when there is nothing to describe', async () => {
    runGitMock.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const d = deps();
    await expect(suggestCommitMessage({ ...base, scope: scope() }, d)).resolves.toBeNull();
    expect(d.oneShotLocal).not.toHaveBeenCalled();
  });

  it('returns null when the model is unavailable', async () => {
    const d = deps({ oneShotLocal: vi.fn().mockResolvedValue(null) });
    await expect(suggestCommitMessage({ ...base, scope: scope() }, d)).resolves.toBeNull();
  });
});
