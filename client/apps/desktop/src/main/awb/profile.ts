/**
 * Kwork Server 账号的个人资料（显示名、头像）。Solo、Team 共用应用设置里的「个人资料」。
 *
 * Server 上存一份（`/team/v1/me/profile`，团队空间里别人看到的就是它），本机 `awb-profile.json` 留一份给侧栏、设置卡片：
 *
 * - 保存：先存本机再写 Server；Server 连不上就记成待同步，下次启动 / 登录时补写
 * - 启动 / 登录：有待同步的先补写，没有就照 Server 的来（换台电脑也拿得到头像，管理端改的名字也跟过来）
 * - Server 说头像丢了（`avatar_missing`，对象存储里的图没了）：拿本机那份传回去补上，不拿空头像覆盖本机
 *
 * 本机没有这份文件（老用户升级、刚登录）时显示名照旧取登录凭证里的 displayName。
 */
import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';

import { dataOwnerStorageKey } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { TeamHttpError, teamRequest } from '../team/teamHttp.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { awbDataOwnerId, readAwbSessionCredentials, type AwbSessionCredentials } from './store.js';

const log = createLogger('awb/profile');

const FILE_NAME = 'awb-profile.json';
const PROFILE_PATH = '/team/v1/me/profile';

export interface AwbLocalProfile {
  /** 这份资料是哪个账号的（awb-session.json 的 user） */
  user: string;
  displayName: string;
  /** 头像 data URL；空串 = 没设 */
  avatar: string;
  /** 本机改了、还没写到 Server */
  pending: boolean;
}

interface ServerProfile {
  display_name: string;
  avatar: string;
  /** 设过头像、Server 的对象存储里却丢了（`avatar` 是空串） */
  avatar_missing: boolean;
}

function filePath(credentials: AwbSessionCredentials): string {
  return path.join(app.getPath('userData'), 'owners', dataOwnerStorageKey(awbDataOwnerId(credentials)), FILE_NAME);
}

/** 本机资料；不是这个账号的、文件坏了都当没有。 */
export function readAwbLocalProfile(credentials: AwbSessionCredentials): AwbLocalProfile | null {
  const user = credentials.user;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(credentials), 'utf8')) as Partial<AwbLocalProfile>;
    if (raw.user !== user || typeof raw.displayName !== 'string' || typeof raw.avatar !== 'string')
      return null;
    return {
      user,
      displayName: raw.displayName,
      avatar: raw.avatar,
      pending: raw.pending === true,
    };
  } catch {
    return null;
  }
}

function writeLocal(credentials: AwbSessionCredentials, profile: AwbLocalProfile): void {
  atomicWriteFileSync(filePath(credentials), `${JSON.stringify(profile)}\n`);
}

function fromServer(user: string, server: ServerProfile): AwbLocalProfile {
  return { user, displayName: server.display_name, avatar: server.avatar || '', pending: false };
}

/** 照 Server 的来；Server 头像丢了而本机有，就传回去补上，补不上也留着本机那份（下次启动再补）。 */
async function settle(user: string, server: ServerProfile, local: AwbLocalProfile | null): Promise<AwbLocalProfile> {
  if (!server.avatar_missing || !local?.avatar) return fromServer(user, server);
  log.warn('server lost the avatar object; re-uploading the local copy');
  try {
    return fromServer(user, await teamRequest<ServerProfile>('PATCH', PROFILE_PATH, { avatar: local.avatar }));
  } catch (error) {
    log.warn('avatar re-upload failed; keeping the local copy', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ...fromServer(user, server), avatar: local.avatar };
  }
}

const same = (a: AwbLocalProfile | null, b: AwbLocalProfile) =>
  a !== null && a.displayName === b.displayName && a.avatar === b.avatar && a.pending === b.pending;

/** Server 拒收（参数不对）才算保存失败；连不上、超时、5xx 都算「先存本机」。 */
function rejectedByServer(error: unknown): boolean {
  return (
    error instanceof TeamHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![401, 408, 429].includes(error.status)
  );
}

/**
 * 保存资料。不传的字段不改；avatar 传 null 清掉。
 * 返回 `synced: false` 表示只存在本机（调用方提示用户）。
 */
export async function saveAwbProfile(changes: {
  displayName?: string;
  avatar?: string | null;
}): Promise<{ synced: boolean }> {
  const creds = readAwbSessionCredentials();
  if (!creds) throw new TeamHttpError('not signed in', 'not_configured', 401);
  const before = readAwbLocalProfile(creds) ?? {
    user: creds.user,
    displayName: creds.displayName,
    avatar: '',
    pending: false,
  };
  const next: AwbLocalProfile = {
    ...before,
    ...(changes.displayName !== undefined ? { displayName: changes.displayName } : {}),
    ...(changes.avatar !== undefined ? { avatar: changes.avatar ?? '' } : {}),
    pending: true,
  };
  // 只发改了的：没改的字段拿本机那份去覆盖，会把别处改的、或 Server 正等着补的值冲掉。上次的改动还没写上去就一起补
  const body: Record<string, string> = before.pending
    ? { display_name: next.displayName, avatar: next.avatar }
    : {};
  if (changes.displayName !== undefined) body.display_name = next.displayName;
  if (changes.avatar !== undefined) body.avatar = next.avatar;
  writeLocal(creds, next);
  try {
    const server = await teamRequest<ServerProfile>('PATCH', PROFILE_PATH, body);
    writeLocal(creds, await settle(creds.user, server, before));
    return { synced: true };
  } catch (error) {
    if (rejectedByServer(error)) {
      writeLocal(creds, before);
      throw error;
    }
    log.warn('profile saved locally; server sync deferred', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { synced: false };
  }
}

/** 启动 / 登录后对一次账：返回本机资料有没有变（变了调用方重新广播登录态）。失败只记日志。 */
export async function syncAwbProfile(): Promise<boolean> {
  const creds = readAwbSessionCredentials();
  if (!creds) return false;
  const local = readAwbLocalProfile(creds);
  const owner = awbDataOwnerId(creds);
  const isCurrent = () => {
    const current = readAwbSessionCredentials();
    return !!current && awbDataOwnerId(current) === owner;
  };
  try {
    const server = local?.pending
      ? await teamRequest<ServerProfile>('PATCH', PROFILE_PATH, {
          display_name: local.displayName,
          avatar: local.avatar,
        })
      : await teamRequest<ServerProfile>('GET', PROFILE_PATH);
    // 请求期间换了账号：不写
    if (!isCurrent()) return false;
    const next = await settle(creds.user, server, local);
    if (!isCurrent()) return false;
    if (same(readAwbLocalProfile(creds), next)) return false;
    writeLocal(creds, next);
    return true;
  } catch (error) {
    log.warn('profile sync skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** 渲染进程已裁成 128 px 的正方形 PNG，这里只把字节拼成 data URL，不再解码或缩放。 */
export function imageDataUrl(buffer: Uint8Array, mimeType: string): string {
  return `data:${mimeType};base64,${Buffer.from(buffer).toString('base64')}`;
}
