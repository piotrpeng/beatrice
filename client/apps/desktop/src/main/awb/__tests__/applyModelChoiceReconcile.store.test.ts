/**
 * 降级应用器 × 真实子agent store —— 锁的是「清为不指定」真的落到了盘上。
 *
 * 另一个测试文件 mock 掉了 store,只验证「调用语义」。这里不 mock store,走真实的
 * override-settings-file 写盘路径,确认:模型被清掉后 `readSubagentModelSettings()`
 * 读回来确实是 null,而不是「调用了一次写但值没变」——那才是真正会漏的错。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settingsDir = path.join(os.tmpdir(), 'cindy-model-choice-reconcile-test');

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => settingsDir) },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'test-owner', generation: 1 }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(settingsDir, ...parts),
}));

// scheduler 冷启动(未 startScheduler)时 storage 为 null —— 本用例只关心子agent。
vi.mock('../../scheduler-host/index.js', () => ({
  getScheduleStorageIfInitialized: () => null,
}));

import {
  readSubagentModelSettings,
  resetSubagentModelSettings,
  writeSubagentModelSettingsPatch,
} from '../../maker-host/subagent-model-settings-store.js';
import { applyModelChoiceReconcile } from '../applyModelChoiceReconcile.js';
import { recordAwbModelCatalog, resetAwbModelCatalogSnapshot } from '../modelCatalogSnapshot.js';

const CATALOG = { models: [{ id: 'grok-4.6' }, { id: 'gpt-5.5' }] };

beforeEach(() => {
  fs.mkdirSync(settingsDir, { recursive: true });
  resetSubagentModelSettings();
  resetAwbModelCatalogSnapshot();
});

afterEach(() => {
  resetSubagentModelSettings();
  fs.rmSync(settingsDir, { recursive: true, force: true });
});

describe('applyModelChoiceReconcile against the real store', () => {
  it('actually clears an overridden subagent model that left the catalog', async () => {
    writeSubagentModelSettingsPatch({ claudeCode: 'claude-opus-5', claudeCodeProviderId: 'xd' });
    expect(readSubagentModelSettings().claudeCode).toBe('claude-opus-5');
    recordAwbModelCatalog(CATALOG, 'claude-code');

    const changed = await applyModelChoiceReconcile('claude-code');

    expect(changed).toBe(1);
    const after = readSubagentModelSettings();
    expect(after.claudeCode).toBeNull();
    // 模型没了,来源不能留成孤儿。
    expect(after.claudeCodeProviderId).toBeNull();
  });

  it('keeps a subagent model that is still in the catalog', async () => {
    writeSubagentModelSettingsPatch({ claudeCode: 'gpt-5.5' });
    recordAwbModelCatalog(CATALOG, 'claude-code');

    expect(await applyModelChoiceReconcile('claude-code')).toBe(0);
    expect(readSubagentModelSettings().claudeCode).toBe('gpt-5.5');
  });

  it('does not clear anything when the catalog has not been read', async () => {
    writeSubagentModelSettingsPatch({ claudeCode: 'claude-opus-5' });
    // 刻意不 recordAwbModelCatalog —— 模拟冷启动。

    expect(await applyModelChoiceReconcile('claude-code')).toBe(0);
    expect(readSubagentModelSettings().claudeCode).toBe('claude-opus-5');
  });

  it('applies to codex independently of claude-code', async () => {
    writeSubagentModelSettingsPatch({ claudeCode: 'gpt-5.5', codex: 'gpt-4-gone' });
    recordAwbModelCatalog(CATALOG, 'codex');

    await applyModelChoiceReconcile('codex');

    const after = readSubagentModelSettings();
    expect(after.codex).toBeNull();
    // Claude 那份没被这个引擎的目录动过。
    expect(after.claudeCode).toBe('gpt-5.5');
  });
});
