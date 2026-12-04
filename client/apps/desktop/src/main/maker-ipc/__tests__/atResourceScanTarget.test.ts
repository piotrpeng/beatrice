/**
 * `@` 资源面板的扫描路由。
 *
 * 回归点：`awbServerWorkdir('ssh://host/dir')` 会换算成 scratch 的
 * `awb://ssh-<slug>`。先判 AWB 再判 ssh 会让 2026-08-28 补的远端扫描变成死代码，
 * SSH 项目里 @ 只能搜到 scratch 工作区。
 */
import { describe, expect, it } from 'vitest';

import { resolveAtResourceScanTarget } from '../atResourceScanTarget.js';

describe('resolveAtResourceScanTarget', () => {
  it('routes ssh:// projects to the remote host scan before the AWB scratch workspace', () => {
    expect(resolveAtResourceScanTarget('ssh://web-1/srv/app')).toEqual({
      kind: 'ssh',
      workdir: 'ssh://web-1/srv/app',
    });
  });

  it('routes awb:// worktrees to the Server workspace scan, keeping the sub-path', () => {
    expect(resolveAtResourceScanTarget('awb://ws/.kwork-worktrees/fix')).toEqual({
      kind: 'awb',
      workdir: 'awb://ws/.kwork-worktrees/fix',
    });
  });

  it('trims input and leaves local absolute paths on the local scanner', () => {
    expect(resolveAtResourceScanTarget('  awb://ws  ')).toEqual({
      kind: 'awb',
      workdir: 'awb://ws',
    });
    expect(resolveAtResourceScanTarget('C:/work/repo')).toBeNull();
    expect(resolveAtResourceScanTarget('/home/dev/repo')).toBeNull();
  });

  it('rejects empty / non-string input', () => {
    expect(resolveAtResourceScanTarget('   ')).toBeNull();
    expect(resolveAtResourceScanTarget(null)).toBeNull();
    expect(resolveAtResourceScanTarget(42)).toBeNull();
  });
});
