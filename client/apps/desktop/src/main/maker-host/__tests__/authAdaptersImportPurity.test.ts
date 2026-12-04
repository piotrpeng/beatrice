/**
 * authAdaptersImportPurity.test.ts —— auth-adapters「import 零副作用」回归守卫。
 * ---------------------------------------------------------------------------
 * 背景(2026-07-03 事故):auth-adapters 模块底部导出 import 即构造的单例,当时
 * DesktopCodexAuthAdapter 构造函数里 fire-and-forget 地建 codex-home 骨架并把
 * ~/.codex/auth.json 硬链过来。deviceLinkHostDispatch.test 把 userData mock 成
 * `process.env.TEMP ?? process.cwd()`(TEMP 是 Windows 独有变量),macOS 上回落
 * cwd = apps/desktop,于是**含真实 ChatGPT OAuth 凭证硬链的 codex-home 被整套
 * 生成进 git 仓库工作区**(untracked、未被 ignore,一次 `git add -A` 就会提交)。
 *
 * 修复后的约定(本测试固化):import auth-adapters 不允许产生任何文件系统写入 ——
 * 目录/软链/硬链/marker 一律不许出现;预热统一走显式 warmUp()(maker-host 装配时调)。
 */
// Modified by the Kwork project.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const h = vi.hoisted(() => ({ userDataDir: '' }));

vi.mock('electron', () => ({
  app: {
    // 返回专属空目录:import 后目录必须依然是空的(存在写入即失败)。
    getPath: () => h.userDataDir,
    getAppPath: () => h.userDataDir,
    isPackaged: false,
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

// 同 providerOneShot.test:剪断 maker-core runtime 图,只保留 auth-adapters 需要的类型面。
vi.mock('@cindy/maker-core', () => ({}));

describe('auth-adapters import purity', () => {
  let root: string;
  let preexistingEntries: Set<string> | null;
  const cwdCodexHome = path.join(process.cwd(), 'codex-home');

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-auth-import-purity-'));
    h.userDataDir = path.join(root, 'user-data');
    fs.mkdirSync(h.userDataDir);
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'));
    preexistingEntries = fs.existsSync(cwdCodexHome) ? new Set(fs.readdirSync(cwdCodexHome)) : null;
    await import('../auth-adapters.js');
    // Give any fire-and-forget work started by import a chance to run.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  afterAll(() => {
    vi.restoreAllMocks();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('importing the module (and its singletons) must not write to the filesystem', () => {
    expect(fs.readdirSync(h.userDataDir)).toEqual([]);
    const baseline = preexistingEntries;
    if (baseline === null) {
      expect(fs.existsSync(cwdCodexHome)).toBe(false);
    } else {
      const added = fs.readdirSync(cwdCodexHome).filter((e) => !baseline.has(e));
      expect(added).toEqual([]);
    }
  });
});
