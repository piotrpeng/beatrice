/**
 * Kwork Server 账号的个人资料：先存本机再写 Server，连不上记待同步，启动时补写或照 Server 的来。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const userDataDir = mkdtempSync(join(tmpdir(), 'awb-profile-'));
const creds = {
  user: 'user-1', operator: 'alice', displayName: 'Alice',
  controlPlaneUrl: 'https://cp.example.test', nodeUrl: 'https://node.example.test',
  nodeId: 'node', nodeAccessToken: 'token', nodeExpiresAt: 900_000,
};
const request = vi.fn();

vi.mock('electron', () => ({ app: { getPath: () => userDataDir }, nativeImage: {} }));
vi.mock('../store.js', async (original) => ({
  ...(await original<typeof import('../store.js')>()),
  readAwbSessionCredentials: () => creds,
}));
vi.mock('../../team/teamHttp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../team/teamHttp.js')>()),
  teamRequest: (...args: unknown[]) => request(...args),
}));

import { TeamHttpError } from '../../team/teamHttp.js';
import { imageDataUrl, readAwbLocalProfile, saveAwbProfile, syncAwbProfile } from '../profile.js';

const PNG = 'data:image/png;base64,AAAA';

beforeEach(() => {
  rmSync(join(userDataDir, 'owners'), { recursive: true, force: true });
  request.mockReset();
});

afterAll(() => rmSync(userDataDir, { recursive: true, force: true }));

describe('saveAwbProfile', () => {
  it('写到 Server 后本机照 Server 返回的存', async () => {
    request.mockResolvedValue({ display_name: 'Alice 2', avatar: PNG });
    expect(await saveAwbProfile({ displayName: 'Alice 2', avatar: PNG })).toEqual({ synced: true });
    expect(request).toHaveBeenCalledWith('PATCH', '/team/v1/me/profile', { display_name: 'Alice 2', avatar: PNG });
    expect(readAwbLocalProfile(creds)).toEqual({ user: 'user-1', displayName: 'Alice 2', avatar: PNG, pending: false });
  });

  it('Server 连不上：本机照存、记待同步，启动时补写', async () => {
    request.mockRejectedValueOnce(new TeamHttpError('connect ECONNREFUSED', 'network'));
    expect(await saveAwbProfile({ avatar: PNG })).toEqual({ synced: false });
    expect(readAwbLocalProfile(creds)).toEqual({ user: 'user-1', displayName: 'Alice', avatar: PNG, pending: true });

    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG });
    expect(await syncAwbProfile()).toBe(true);
    expect(request).toHaveBeenLastCalledWith('PATCH', '/team/v1/me/profile', { display_name: 'Alice', avatar: PNG });
    expect(readAwbLocalProfile(creds)?.pending).toBe(false);
  });

  it('Server 拒收（参数不对）：本机回到原样并报错', async () => {
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: '' });
    await saveAwbProfile({ displayName: 'Alice' });
    request.mockRejectedValueOnce(new TeamHttpError('avatar must be an image data URL', 'team_avatar_invalid', 400));
    await expect(saveAwbProfile({ avatar: 'x' })).rejects.toThrow('avatar must be an image');
    expect(readAwbLocalProfile(creds)).toEqual({ user: 'user-1', displayName: 'Alice', avatar: '', pending: false });
  });

  it('清头像传空串', async () => {
    request.mockResolvedValue({ display_name: 'Alice', avatar: '' });
    await saveAwbProfile({ avatar: null });
    expect(request).toHaveBeenCalledWith('PATCH', '/team/v1/me/profile', { avatar: '' });
  });

  it('只发改了的字段；上次没写上去的改动一起补', async () => {
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG, avatar_missing: false });
    await saveAwbProfile({ avatar: PNG });
    request.mockResolvedValueOnce({ display_name: 'Bob', avatar: PNG, avatar_missing: false });
    await saveAwbProfile({ displayName: 'Bob' });
    expect(request).toHaveBeenLastCalledWith('PATCH', '/team/v1/me/profile', { display_name: 'Bob' });

    request.mockRejectedValueOnce(new TeamHttpError('connect ECONNREFUSED', 'network'));
    await saveAwbProfile({ displayName: 'Carol' });
    request.mockResolvedValueOnce({ display_name: 'Carol', avatar: '', avatar_missing: false });
    await saveAwbProfile({ avatar: null });
    expect(request).toHaveBeenLastCalledWith('PATCH', '/team/v1/me/profile', { display_name: 'Carol', avatar: '' });
  });

  it('只改名字时 Server 说头像丢了：拿本机那份传回去补上', async () => {
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG, avatar_missing: false });
    await saveAwbProfile({ avatar: PNG });
    request
      .mockResolvedValueOnce({ display_name: 'Bob', avatar: '', avatar_missing: true })
      .mockResolvedValueOnce({ display_name: 'Bob', avatar: PNG, avatar_missing: false });
    expect(await saveAwbProfile({ displayName: 'Bob' })).toEqual({ synced: true });
    expect(request).toHaveBeenLastCalledWith('PATCH', '/team/v1/me/profile', { avatar: PNG });
    expect(readAwbLocalProfile(creds)).toEqual({ user: 'user-1', displayName: 'Bob', avatar: PNG, pending: false });
  });
});

describe('syncAwbProfile', () => {
  it('本机没有头像、Server 有：用 Server 的（换电脑）', async () => {
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG });
    expect(await syncAwbProfile()).toBe(true);
    expect(request).toHaveBeenCalledWith('GET', '/team/v1/me/profile');
    expect(readAwbLocalProfile(creds)?.avatar).toBe(PNG);
    // 再对一次没变化：不重新广播
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG });
    expect(await syncAwbProfile()).toBe(false);
  });

  it('连不上或旧版 Server 没有接口：什么都不改', async () => {
    request.mockRejectedValueOnce(new TeamHttpError('not found', 'not_found', 404));
    expect(await syncAwbProfile()).toBe(false);
    expect(readAwbLocalProfile(creds)).toBeNull();
  });

  it('Server 头像丢了（对象存储里没了）：拿本机那份传回去补上，不拿空头像覆盖本机', async () => {
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG, avatar_missing: false });
    await syncAwbProfile();
    request
      .mockResolvedValueOnce({ display_name: 'Alice', avatar: '', avatar_missing: true })
      .mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG, avatar_missing: false });
    expect(await syncAwbProfile()).toBe(false);
    expect(request).toHaveBeenLastCalledWith('PATCH', '/team/v1/me/profile', { avatar: PNG });
    expect(readAwbLocalProfile(creds)?.avatar).toBe(PNG);
  });

  it('补传失败：本机那份留着，下次启动再补', async () => {
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG, avatar_missing: false });
    await syncAwbProfile();
    request
      .mockResolvedValueOnce({ display_name: 'Alice', avatar: '', avatar_missing: true })
      .mockRejectedValueOnce(new TeamHttpError('connect ECONNREFUSED', 'network'));
    await syncAwbProfile();
    expect(readAwbLocalProfile(creds)).toEqual({ user: 'user-1', displayName: 'Alice', avatar: PNG, pending: false });
  });

  it('真没设头像（没有丢失标记）：照 Server 清掉', async () => {
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG, avatar_missing: false });
    await syncAwbProfile();
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: '', avatar_missing: false });
    expect(await syncAwbProfile()).toBe(true);
    expect(readAwbLocalProfile(creds)?.avatar).toBe('');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('别的账号留下的本机资料不算数', async () => {
    request.mockResolvedValueOnce({ display_name: 'Alice', avatar: PNG });
    await syncAwbProfile();
    expect(readAwbLocalProfile({ ...creds, user: 'user-2' })).toBeNull();
    expect(readAwbLocalProfile({ ...creds, controlPlaneUrl: 'https://other.example.test' })).toBeNull();
  });
});

describe('imageDataUrl', () => {
  it('原样拼成 data URL，不解码也不改字节', () => {
    expect(imageDataUrl(new Uint8Array([1, 2, 3]), 'image/png')).toBe('data:image/png;base64,AQID');
  });
});
