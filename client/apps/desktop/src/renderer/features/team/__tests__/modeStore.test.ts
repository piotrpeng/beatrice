// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: { get } }));

import { TeamApiError } from '../api';
import { loadMode, loadRoute, modeHomePath, modeSpaceId, resolveModePath, saveMode, saveRoute, teamMode } from '../modeStore';

describe('team modeStore', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to solo and restores the last saved mode synchronously', () => {
    expect(loadMode('u1')).toBe('solo');
    saveMode('u1', teamMode('s1'));
    expect(loadMode('u1')).toBe('team:s1');
    saveMode('u1', 'solo');
    expect(loadMode('u1')).toBe('solo');
  });

  it('keeps modes separate per account', () => {
    saveMode('u1', teamMode('s1'));
    saveMode('u2', teamMode('s2'));
    expect(loadMode('u1')).toBe('team:s1');
    expect(loadMode('u2')).toBe('team:s2');
    expect(loadMode('u3')).toBe('solo');
  });

  it('ignores signed-out owners and garbage values', () => {
    saveMode(null, teamMode('s1'));
    expect(loadMode(null)).toBe('solo');
    localStorage.setItem('team.mode.v1.owner.u1', 'team:');
    expect(loadMode('u1')).toBe('solo');
    localStorage.setItem('team.mode.v1.owner.u1', 'weird');
    expect(loadMode('u1')).toBe('solo');
  });

  it('maps a mode to its home page', () => {
    expect(modeHomePath('solo')).toBe('/cc-agent');
    expect(modeHomePath(teamMode('a b'))).toBe('/team/a%20b/inbox');
    expect(modeSpaceId(teamMode('s1'))).toBe('s1');
    expect(modeSpaceId('solo')).toBeNull();
  });

  it('remembers one route per mode, only routes that belong to it, and keeps the latest 30', () => {
    saveRoute('u1', 'solo', '/cc-agent/abc');
    saveRoute('u1', 'solo', '/team/s1/inbox');
    saveRoute('u1', 'solo', '/settings?tab=general');
    saveRoute('u1', teamMode('s1'), '/team/s1/issues/i1');
    saveRoute('u1', teamMode('s1'), '/team/s2/issues');
    expect(loadRoute('u1', 'solo')).toBe('/cc-agent/abc');
    expect(loadRoute('u1', teamMode('s1'))).toBe('/team/s1/issues/i1');
    expect(loadRoute('u2', 'solo')).toBeNull();
    for (let i = 0; i < 31; i++) saveRoute('u1', teamMode(`x${i}`), `/team/x${i}/inbox`);
    expect(loadRoute('u1', 'solo')).toBeNull();
    expect(loadRoute('u1', teamMode('x30'))).toBe('/team/x30/inbox');
  });

  it('restores a saved detail page through a network blip, but not when it is gone', async () => {
    const mode = teamMode('s1');
    saveRoute('u1', mode, '/team/s1/issues/iss_1');
    get.mockRejectedValueOnce(new TeamApiError('fetch failed', 'unknown', 0));
    await expect(resolveModePath('u1', mode)).resolves.toBe('/team/s1/issues/iss_1');
    get.mockRejectedValueOnce(new TeamApiError('gone', 'team_issue_not_found', 404));
    await expect(resolveModePath('u1', mode)).resolves.toBe(modeHomePath(mode));
    get.mockResolvedValueOnce({});
    await expect(resolveModePath('u1', mode)).resolves.toBe('/team/s1/issues/iss_1');
  });
});
