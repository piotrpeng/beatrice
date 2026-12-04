// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import { normalizeDisplayCommand, summarizeShellCommand } from '../commandDisplay';

describe('normalizeDisplayCommand', () => {
  it.each([
    ["/bin/zsh -lc 'git status --short'", 'git status --short'],
    ['/usr/bin/bash -c "gh pr checks 123"', 'gh pr checks 123'],
    ["/usr/bin/env zsh -lc 'pnpm test'", 'pnpm test'],
    ['/bin/zsh -lc pwd', 'pwd'],
    ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "pnpm test"', 'pnpm test'],
    ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -c Get-Location', 'Get-Location'],
    ['cmd.exe /c "git status --short"', 'git status --short'],
    ['cmd /C pnpm test', 'pnpm test'],
  ])('unwraps a known shell launcher: %s', (raw, expected) => {
    expect(normalizeDisplayCommand(raw)).toBe(expected);
  });

  it.each([
    'git status',
    "/bin/zsh -lc 'git status' extra",
    "/bin/zsh -lc 'git status",
    "/tmp/zsh -lc 'git status'",
    String.raw`/bin/zsh -lc git\ status`,
    String.raw`/bin/zsh -lc echo;rm`,
    'pwsh -Command "pnpm test"',
    'cmd.exe /k git status',
  ])('keeps non-wrapper or ambiguous input untouched by returning null: %s', (raw) => {
    expect(normalizeDisplayCommand(raw)).toBeNull();
  });
});

describe('summarizeShellCommand', () => {
  it.each([
    [
      'cd /data/x/server && env -u BASH_ENV timeout 1800 python -m pytest -q -p no:cacheprovider 2>&1 | tail -25',
      'python -m pytest -q -p no:cacheprovider',
    ],
    ["/bin/bash -lc 'cd /a/b && bun run build 2>&1 | head -n 40'", 'bun run build'],
    ['cd "/a b" && cd c; FOO=1 nohup make test', 'make test'],
    ['npm test 2>&1', 'npm test'],
    ['git status --short', 'git status --short'],
    ['跑 Server 全量测试', '跑 Server 全量测试'],
    ['cd /only/cd', 'cd /only/cd'],
  ])('%s', (raw, expected) => {
    expect(summarizeShellCommand(raw)).toBe(expected);
  });
});
