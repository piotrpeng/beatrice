import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  getAwbProductMode,
  isAwbProductModeEnabled,
  awbHiddenVendors,
  awbHiddenSettingsTabs,
  awbRequireRemoteWorkspace,
  awbHideDialogueEntry,
  awbHideDeviceLinkEntry,
  awbHiddenLocales,
  isLocalProjectWorkspaceBlocked,
  isDialogueWorkspaceBlocked,
  isAwbDefaultDialogueWorkspace,
  resolveProductDialogueWorkingDir,
} from '../awbProductMode';

const KEYS = ['AWB_PRODUCT_MODE', 'CINDY_AWB_PRODUCT'] as const;

describe('awbProductMode', () => {
  const prev: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it('defaults enabled for workbench fork', () => {
    expect(isAwbProductModeEnabled()).toBe(true);
    const m = getAwbProductMode();
    expect(m.enabled).toBe(true);
    expect(m.preferLocalMode).toBe(true);
    expect(m.hiddenVendors).toEqual([]);
    expect(m.hideSettingsTabs).toEqual(['im-bot', 'voice-input', 'billing', 'agent-island']);
    expect(m.defaultAgentKind).toBe('cc');
    expect(m.requireRemoteWorkspace).toBe(true);
    expect(m.hideDialogueEntry).toBe(false);
    expect(m.hideDeviceLinkEntry).toBe(true);
    expect(awbHiddenLocales()).toEqual(['ja', 'ko']);
  });

  it('respects AWB_PRODUCT_MODE=0', () => {
    process.env.AWB_PRODUCT_MODE = '0';
    expect(isAwbProductModeEnabled()).toBe(false);
    expect(getAwbProductMode().hiddenVendors).toEqual([]);
    expect(awbHiddenVendors()).toEqual([]);
    expect(awbHiddenSettingsTabs()).toEqual([]);
    expect(awbRequireRemoteWorkspace()).toBe(false);
    expect(awbHideDialogueEntry()).toBe(false);
    expect(awbHideDeviceLinkEntry()).toBe(false);
    expect(awbHiddenLocales()).toEqual([]);
  });

  it('respects AWB_PRODUCT_MODE=1', () => {
    process.env.AWB_PRODUCT_MODE = '1';
    expect(isAwbProductModeEnabled()).toBe(true);
    expect(awbHiddenVendors()).toEqual([]);
    expect(awbRequireRemoteWorkspace()).toBe(true);
    expect(awbHiddenLocales()).toEqual(['ja', 'ko']);
  });

  it('CINDY_AWB_PRODUCT alias works', () => {
    process.env.CINDY_AWB_PRODUCT = 'false';
    expect(isAwbProductModeEnabled()).toBe(false);
  });

  it('blocks local project and empty dialogue under product mode', () => {
    process.env.AWB_PRODUCT_MODE = '1';
    expect(
      isLocalProjectWorkspaceBlocked({ workingDir: '/repo', remoteHostId: null }),
    ).toBe(true);
    expect(
      isLocalProjectWorkspaceBlocked({ workingDir: 'awb://repo', remoteHostId: 'awb' }),
    ).toBe(false);
    expect(
      isLocalProjectWorkspaceBlocked({ workingDir: 'ssh://my-ssh/repo', remoteHostId: 'my-ssh' }),
    ).toBe(false);
    expect(isDialogueWorkspaceBlocked({})).toBe(true);
    expect(
      isDialogueWorkspaceBlocked({
        workingDir: null,
        remoteHostId: null,
      }),
    ).toBe(true);
    expect(
      isDialogueWorkspaceBlocked({
        workingDir: 'awb://default',
        remoteHostId: 'awb',
      }),
    ).toBe(false);
    expect(isDialogueWorkspaceBlocked({ workingDir: '/repo' })).toBe(false);
    expect(
      isAwbDefaultDialogueWorkspace({
        workingDir: 'awb://default',
        remoteHostId: 'awb',
      }),
    ).toBe(true);
    expect(resolveProductDialogueWorkingDir(null)).toBe('awb://default');
    expect(resolveProductDialogueWorkingDir('dev-1')).toBeNull();
  });
});
