import { describe, expect, it } from 'vitest';

import { isReadOnlyBashCommand } from '../readOnlyBash.js';

describe('isReadOnlyBashCommand', () => {
  it('放行纯读命令', () => {
    for (const command of [
      'ls -la',
      'git status',
      'git --no-pager diff HEAD',
      'grep -rn foo src/',
      'cat package.json | head -20',
      'cd client && ls',
      'find . -name "*.ts"',
      'ls & git status',
      'sort -n a.txt',
      'uniq a.txt',
      'git log --oneline -5',
    ]) {
      expect(isReadOnlyBashCommand(command), command).toBe(true);
    }
  });

  it('会写文件的命令一律降级', () => {
    for (const command of [
      'echo hi > out.txt',
      'ls >> log.txt',
      'cat a.txt | tee b.txt',
      'sed -i s/a/b/ f.ts',
      'git checkout .',
      'git commit -m x',
      'rm -rf dist',
      'mv a b',
      'pnpm build',
      'python fix.py',
      'ls `rm -rf x`',
      'echo $(rm -rf x)',
      'git status && rm x',
      'ls & rm -rf x',
      'cat a & mv a b',
      'find . -delete',
      "find . -name '*.log' -exec rm {} +",
      'fd -e log -x rm',
      'sort -o a b',
      'sort --output=a b',
      'uniq in out',
      'tree -o out.txt',
      'git diff --output=p.patch',
    ]) {
      expect(isReadOnlyBashCommand(command), command).toBe(false);
    }
  });

  it('认不出的输入按会写处理', () => {
    expect(isReadOnlyBashCommand(undefined)).toBe(false);
    expect(isReadOnlyBashCommand(123)).toBe(false);
    expect(isReadOnlyBashCommand('  ')).toBe(false);
    expect(isReadOnlyBashCommand('mystery-tool --go')).toBe(false);
  });
});
