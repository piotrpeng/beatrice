/**
 * awb:// / ssh:// 工作区安装前置检查脚本：awb 写进 Server 工作区、命令用工作区相对路径，
 * 不碰本机磁盘；ssh 项目直接拒绝。
 *
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const awbWriteFile = vi.fn(async () => {});
const awbReadFile = vi.fn(async () => ({ relPath: '', content: 'process.exit(0)\n', size: 0, mtimeMs: 0, truncated: false }));
const executePreRunHook = vi.fn(async () => ({ status: 'skipped', decision: 'skip', exitCode: 2 }));

vi.mock('../../awb/fsBridge.js', () => ({ awbWriteFile, awbReadFile }));
vi.mock('../pre-run-hook.js', () => ({ executePreRunHook }));

const { installHookScript, generateHookScript, stabilizeHookCommand } = await import('../hook-script-generator');

const deps = { maker: null, fallbackDir: '/should/not/be/used' };

describe('awb:// 工作区的前置检查脚本', () => {
  beforeEach(() => {
    awbWriteFile.mockClear();
    executePreRunHook.mockClear();
  });

  it('script 模式写进 Server 工作区，命令用相对路径，自测在同一工作区跑', async () => {
    const result = await installHookScript(deps, {
      script: 'process.exit(2)',
      scheduleName: 'Nightly Round',
      workingDir: 'awb://kwork-repo-only',
    });
    expect(awbWriteFile).toHaveBeenCalledWith(
      'awb://kwork-repo-only',
      'scripts/schedule-checks/nightly-round.mjs',
      'process.exit(2)\n',
    );
    expect(result.command).toBe('node scripts/schedule-checks/nightly-round.mjs');
    expect(result.filePath).toBe('awb://kwork-repo-only/scripts/schedule-checks/nightly-round.mjs');
    expect(executePreRunHook).toHaveBeenCalledWith(
      expect.objectContaining({ command: result.command, cwd: 'awb://kwork-repo-only' }),
    );
    expect(result.test.decision).toBe('skip');
  });

  it('修改流覆写旧脚本的同一相对路径', async () => {
    await installHookScript(deps, {
      script: 'process.exit(0)',
      scheduleName: 'Renamed',
      workingDir: 'awb://ws',
      currentCommand: 'node scripts/schedule-checks/old-name.mjs',
    });
    expect(awbWriteFile).toHaveBeenCalledWith('awb://ws', 'scripts/schedule-checks/old-name.mjs', 'process.exit(0)\n');
  });

  it('description 模式读旧脚本、生成后写进 Server 工作区', async () => {
    const result = await generateHookScript(
      { ...deps, requestText: async () => ({ ok: true as const, text: '```js\nprocess.exit(2)\n```', providerId: 'p', model: 'm', transport: 'codex-responses' as const }) },
      { description: 'only when new commits', workingDir: 'awb://ws', currentCommand: 'node scripts/schedule-checks/x.mjs' },
    );
    expect(awbReadFile).toHaveBeenCalledWith('awb://ws', 'scripts/schedule-checks/x.mjs');
    expect(awbWriteFile).toHaveBeenCalledWith('awb://ws', 'scripts/schedule-checks/x.mjs', 'process.exit(2)\n');
    expect(result.command).toBe('node scripts/schedule-checks/x.mjs');
  });

  it('保存任务时相对命令原样保留，不去本机找文件', () => {
    expect(stabilizeHookCommand('node scripts/schedule-checks/x.mjs', 'awb://ws', () => false)).toBe(
      'node scripts/schedule-checks/x.mjs',
    );
  });
});

describe('ssh:// 项目的前置检查脚本', () => {
  it('入口直接拒绝并说明原因', async () => {
    awbWriteFile.mockClear();
    await expect(
      installHookScript(deps, { script: 'process.exit(0)', workingDir: 'ssh://host/home/me/proj' }),
    ).rejects.toThrow(/SSH 项目的定时任务不支持前置检查脚本/);
    expect(awbWriteFile).not.toHaveBeenCalled();
  });
});
