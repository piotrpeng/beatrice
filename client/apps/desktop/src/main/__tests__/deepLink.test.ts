/** deepLink: argv / URL 解析、main-window 导航、pending handoff 与 OS 协议注册边界单测。 */
// Modified by the Kwork project.

import { describe, it, expect } from 'vitest';
import { app, type BrowserWindow } from 'electron';

// vitest does not initialize Electron; provide only the app/window surface used below.
vi.mock('electron', () => ({
  app: { get isPackaged() { return false; }, focus: vi.fn(), setAsDefaultProtocolClient: vi.fn() },
  BrowserWindow: class {},
}));

// logger 依赖 electron-log + app path, 在测试里要么 mock 要么吞日志。给个 noop logger。
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }),
}));

const nameRegistration = vi.hoisted(() => ({ register: vi.fn(async () => undefined) }));
vi.mock('../deepLinkWindowsRegistration', () => ({
  registerWindowsDeepLinkName: nameRegistration.register,
}));

import { afterEach, beforeEach, vi } from 'vitest';
import { registerWindowsDeepLinkName } from '../deepLinkWindowsRegistration';
import { DEEP_LINK_SCHEMES } from '../../shared/deepLinkSchemes';

const ownerBoundary = vi.hoisted(() => ({ key: 'owner-a:1', pending: false }));
vi.mock('../appSessionState', () => ({
  activeOwnerScopeKey: () => ownerBoundary.key,
  isAppSessionBoundaryPending: () => ownerBoundary.pending,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: ownerBoundary.key, ownerGeneration: 1 }),
}));
import {
  registerDeepLinkProtocol,
  parseDeepLink,
  buildFocusDeepLink,
  buildProjectDeepLink,
  buildSessionDeepLink,
  buildSessionMessageDeepLink,
  buildHistorySessionDeepLink,
  findDeepLinkInArgv,
  findOpenFolderInArgv,
  findOpenShareFileInArgv,
  DEEP_LINK_PROTOCOL,
  OPEN_FOLDER_FLAG,
  OPEN_SHARE_FILE_FLAG,
  focusMainWindow,
  openMainWindowVoiceSettings,
  openMainWindowSession,
  handleIncomingDeepLink,
  takePendingDeepLink,
  setDeepLinkMainWindow,
} from '../deepLink';

// D-1931: 内部通知属于产生时的数据归属；外部链接可跨登录后消费。
describe('buffered session notification ownership', () => {
  beforeEach(() => {
    setDeepLinkMainWindow(null);
    takePendingDeepLink();
    ownerBoundary.key = 'owner-a:1';
    ownerBoundary.pending = false;
  });
  afterEach(() => {
    setDeepLinkMainWindow(null);
    takePendingDeepLink();
  });

  it('consumes a same-owner notification only once', () => {
    openMainWindowSession('session-a');
    expect(takePendingDeepLink()).toEqual({ type: 'session', id: 'session-a' });
    expect(takePendingDeepLink()).toBeNull();
  });

  it.each(['owner-b:2', 'owner-a:3'])('drops an internal notification after boundary %s', (key) => {
    openMainWindowSession('session-a');
    ownerBoundary.key = key;
    expect(takePendingDeepLink()).toBeNull();
    ownerBoundary.key = 'owner-a:1';
    expect(takePendingDeepLink()).toBeNull();
  });

  it('drops a notification once owner teardown begins, before the owner key changes', () => {
    openMainWindowSession('session-a');
    ownerBoundary.pending = true;
    expect(takePendingDeepLink()).toBeNull();
  });

  it('keeps external links through login and removes an overwritten internal owner scope', () => {
    openMainWindowSession('session-a');
    handleIncomingDeepLink('kwork://session/external?message=anchor', 'open-url');
    ownerBoundary.key = 'owner-b:2';
    expect(takePendingDeepLink()).toEqual({
      type: 'session', id: 'external', messageClientId: 'anchor',
    });
  });

  it('binds a new internal notification even when it replaces an external link', () => {
    handleIncomingDeepLink('kwork://session/external', 'open-url');
    openMainWindowSession('session-a');
    ownerBoundary.key = 'owner-b:2';
    expect(takePendingDeepLink()).toBeNull();
  });
});

describe('history task links', () => {
  // 历史工具拿到的 id 可能是 deviceId::sessionId 限定形式;链接必须指向所属电脑,
  // 且不能把限定前缀写进 URL。
  it.each([
    ['task/一', 'host', 'task/一', 'host'],
    ['local::task', 'host', 'task', 'host'],
    ['other::task', 'host', 'task', 'other'],
  ])('routes %s to its owning computer', (key, localDeviceId, sessionId, deviceId) => {
    const url = buildHistorySessionDeepLink(key, localDeviceId);
    expect(parseDeepLink(url)).toEqual({ type: 'session', id: sessionId, deviceId });
    expect(new URL(url).searchParams.get('device')).toBe(deviceId);
    expect(url).not.toContain('::');
  });
});

describe('production Team chat deep links', () => {
  afterEach(() => { setDeepLinkMainWindow(null); takePendingDeepLink(); });

  it.each(['kwork', 'cindy', 'xdt-maker'])('parses %s Team destinations and encoded message anchors without Solo identity', scheme => {
    expect(parseDeepLink(`${scheme}://team/space-1/chat/chat_2`)).toEqual({ type: 'team-chat', spaceId: 'space-1', chatId: 'chat_2' });
    expect(parseDeepLink(`${scheme}://team/%73pace/chat/chat?message=team%3Achat%3Ag1%3Arun%3Atext%3A2%3A0`)).toEqual({
      type: 'team-chat', spaceId: 'space', chatId: 'chat', messageClientId: 'team:chat:g1:run:text:2:0',
    });
  });

  it('rejects malformed Team routes, identity escapes and unexpected query without widening session parsing', () => {
    for (const tail of [
      '/chat/chat', 'space/chat/', 'space/session/chat', 'space/chat/chat/more', 'space/chat/chat/',
      'space/chat/chat#message', 'space/chat/chat?route=/cc-agent/session', 'space/chat/chat?message=',
      'space/chat/chat?message=a&message=b', 'space/chat/chat?message=a&route=b', 'space/chat/chat?message=%',
      'space/chat/chat?message=a%2Fb', 'space/chat/chat?message=a%00b', 'space/chat/chat?message=a%0Ab',
      'space/chat/chat?message=%252F', 'space%0A/chat/chat', 'space/chat/chat%0D', 'space/chat/chat?message=m%0A',
      '%2e%2e/chat/chat', 'space/chat/%2Fchat', 'space/chat/%5Cchat',
      'space/chat/%', 'space/chat/chat?message=' + 'a'.repeat(1025), 's'.repeat(129) + '/chat/chat',
      'space/chat/' + 'c'.repeat(129),
    ]) expect(parseDeepLink(`kwork://team/${tail}`), tail).toBeNull();
    expect(parseDeepLink('kwork://team/' + 'a'.repeat(4097))).toBeNull();
    expect(parseDeepLink('kwork://team/' + 's'.repeat(128) + '/chat/' + 'c'.repeat(128) + '?message=' + 'm'.repeat(1024))).toMatchObject({ type: 'team-chat' });
  });

  it('parses Team issue links from chat-app task results and rejects anything else on that route', () => {
    expect(parseDeepLink('kwork://team/tsp_1/projects/tpj_2')).toEqual({ type: 'team-project', spaceId: 'tsp_1', projectId: 'tpj_2' });
    expect(parseDeepLink('kwork://team/tsp_1/projects/tpj_2/other')).toBeNull();
    expect(parseDeepLink('kwork://team/tsp_1/issues/tiss_2')).toEqual({ type: 'team-issue', spaceId: 'tsp_1', issueId: 'tiss_2' });
    expect(parseDeepLink('kwork://team/tsp_1/issues/tiss_2?deliverable=%E6%8A%A5%E5%91%8A%20A.txt'))
      .toEqual({ type: 'team-issue', spaceId: 'tsp_1', issueId: 'tiss_2', deliverable: '报告 A.txt' });
    expect(parseDeepLink('kwork://team/tsp_1/issues/tiss_2?deliverable=bad%00.txt')).toBeNull();
    for (const tail of ['tsp/issues/', 'tsp/issues/tiss/more', 'tsp/issues/tiss?x=1', 'tsp/issues/%2e%2e', '../issues/tiss',
      'tsp/issues/' + 'i'.repeat(129), 'tsp/issues/tiss#a']) expect(parseDeepLink(`kwork://team/${tail}`), tail).toBeNull();
  });

  it('parses share links and buffers them like any other destination', () => {
    const code = '0123456789abcdef01234567';
    expect(parseDeepLink(`kwork://team/join/${code}`)).toEqual({ type: 'team-join', code });
    for (const tail of ['join/', 'join/abc', `join/${code}0`, `join/${code.toUpperCase()}`, `join/${code}?x=1`, `join/${code}/more`])
      expect(parseDeepLink(`kwork://team/${tail}`), tail).toBeNull();
    setDeepLinkMainWindow(null);
    handleIncomingDeepLink(`kwork://team/join/${code}`, 'open-url');
    // Solo、Team 两个外壳谁先挂谁取（MainLayout / TeamDeepLinkHost）
    expect(takePendingDeepLink()).toEqual({ type: 'team-join', code });
    expect(takePendingDeepLink()).toBeNull();
    const send = vi.fn();
    setDeepLinkMainWindow({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      focus: vi.fn(), webContents: { isLoading: () => false, send } } as unknown as BrowserWindow);
    handleIncomingDeepLink(`kwork://team/join/${code}`, 'second-instance');
    expect(send).toHaveBeenCalledWith('deep-link:navigate', { type: 'team-join', code });
  });

  it('buffers one Team destination across login then dispatches only typed fields to the main window', () => {
    setDeepLinkMainWindow(null);
    takePendingDeepLink();
    handleIncomingDeepLink('kwork://team/space/chat/chat?message=team%3Achat%3Atext%3A2', 'open-url');
    ownerBoundary.key = 'login-owner';
    expect(takePendingDeepLink()).toEqual({ type: 'team-chat', spaceId: 'space', chatId: 'chat', messageClientId: 'team:chat:text:2' });
    expect(takePendingDeepLink()).toBeNull();
    const send = vi.fn();
    setDeepLinkMainWindow({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      focus: vi.fn(), webContents: { isLoading: () => false, send } } as unknown as BrowserWindow);
    handleIncomingDeepLink('kwork://team/space/chat/chat', 'second-instance');
    expect(send).toHaveBeenCalledWith('deep-link:navigate', { type: 'team-chat', spaceId: 'space', chatId: 'chat' });
    handleIncomingDeepLink('kwork://team/space/chat/chat?route=/cc-agent/session', 'second-instance');
    expect(send).toHaveBeenCalledTimes(1);
  });
});

// 未打包实例不注册 OS 协议：dev 启动不能顶掉已安装客户端的系统关联。
describe('OS deep-link registration', () => {
  const defaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
  beforeEach(() => {
    vi.mocked(app.setAsDefaultProtocolClient).mockReset();
    vi.mocked(registerWindowsDeepLinkName).mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (defaultAppDescriptor) Object.defineProperty(process, 'defaultApp', defaultAppDescriptor);
    else Reflect.deleteProperty(process, 'defaultApp');
  });

  // Regression: starting an unpackaged checkout replaced the installed client's OS
  // handler, even after dev exited. Existing parser/handoff tests never called this
  // startup entry. The fake models persistent OS ownership without touching the host.
  it.each([true, undefined])('preserves installed handlers in dev (defaultApp=%s)', defaultApp => {
    Object.defineProperty(process, 'defaultApp', { value: defaultApp, configurable: true });
    const handlers = new Map(DEEP_LINK_SCHEMES.map(scheme => [scheme, 'installed-client']));
    vi.mocked(app.setAsDefaultProtocolClient).mockImplementation(scheme => {
      handlers.set(scheme, 'stock-electron');
      return true;
    });

    registerDeepLinkProtocol();

    expect([...handlers.values()]).toEqual(DEEP_LINK_SCHEMES.map(() => 'installed-client'));
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
    expect(registerWindowsDeepLinkName).not.toHaveBeenCalled();
  });

  it('registers every supported scheme for packaged clients without a dev launch command', () => {
    vi.spyOn(app, 'isPackaged', 'get').mockReturnValue(true);
    vi.mocked(app.setAsDefaultProtocolClient).mockReturnValue(true);

    registerDeepLinkProtocol();

    expect(vi.mocked(app.setAsDefaultProtocolClient).mock.calls).toEqual(
      DEEP_LINK_SCHEMES.map(scheme => [scheme]),
    );
    expect(vi.mocked(registerWindowsDeepLinkName).mock.calls).toEqual(
      DEEP_LINK_SCHEMES.map(scheme => [scheme]),
    );
  });

  it('does not write a Windows display name for a scheme whose registration failed', () => {
    vi.spyOn(app, 'isPackaged', 'get').mockReturnValue(true);
    vi.mocked(app.setAsDefaultProtocolClient).mockImplementation(
      scheme => scheme !== DEEP_LINK_SCHEMES[0],
    );

    registerDeepLinkProtocol();

    expect(vi.mocked(app.setAsDefaultProtocolClient).mock.calls).toEqual(
      DEEP_LINK_SCHEMES.map(scheme => [scheme]),
    );
    expect(vi.mocked(registerWindowsDeepLinkName).mock.calls).toEqual(
      DEEP_LINK_SCHEMES.slice(1).map(scheme => [scheme]),
    );
  });
});

describe('registerDeepLinkProtocol', () => {
  it('writes the Windows display name only for schemes the OS accepted', () => {
    // 未打包实例不再注册 OS 协议，display name 只在 packaged 路径写。
    vi.spyOn(app, 'isPackaged', 'get').mockReturnValue(true);
    const setAsDefault = vi.spyOn(app, 'setAsDefaultProtocolClient');
    setAsDefault.mockReturnValueOnce(true).mockReturnValue(false);
    nameRegistration.register.mockClear();
    try {
      registerDeepLinkProtocol();
      expect(nameRegistration.register).toHaveBeenCalledTimes(1);
      expect(nameRegistration.register).toHaveBeenCalledWith(setAsDefault.mock.calls[0][0]);
    } finally {
      setAsDefault.mockRestore();
    }
  });
});

describe('user-initiated main-window focus', () => {
  it('activates and raises the target window before focusing on Windows', () => {
    const calls: string[] = [];
    const mainWindow = {
      isDestroyed: () => false,
      isVisible: () => false,
      isMinimized: () => true,
      show: vi.fn(() => calls.push('show')),
      restore: vi.fn(() => calls.push('restore')),
      moveTop: vi.fn(() => calls.push('moveTop')),
      focus: vi.fn(() => calls.push('window.focus')),
    };
    vi.mocked(app.focus).mockImplementation(() => calls.push('app.focus'));
    setDeepLinkMainWindow(mainWindow as unknown as BrowserWindow);

    expect(focusMainWindow('win32')).toBe(true);

    expect(calls).toEqual(['show', 'restore', 'app.focus', 'moveTop', 'window.focus']);
    setDeepLinkMainWindow(null);
  });
});

describe('internal main-window navigation', () => {
  it('focuses the main window and routes voice settings to the requested tab', () => {
    const send = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      isVisible: () => false,
      isMinimized: () => true,
      show: vi.fn(),
      restore: vi.fn(),
      focus: vi.fn(),
      webContents: {
        isLoading: () => false,
        send,
      },
    };
    setDeepLinkMainWindow(mainWindow as unknown as BrowserWindow);

    openMainWindowVoiceSettings('providers');

    expect(mainWindow.show).toHaveBeenCalledOnce();
    expect(mainWindow.restore).toHaveBeenCalledOnce();
    expect(mainWindow.focus).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith('deep-link:navigate', {
      type: 'settings',
      tab: 'providers',
    });
    setDeepLinkMainWindow(null);
  });
});

describe('parseDeepLink', () => {
  it('parses session payload', () => {
    expect(parseDeepLink('xdt-maker://session/abc-123')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
  });

  it('parses project payload with URL-encoded workingDir', () => {
    const encoded = encodeURIComponent('C:\\Some Path\\proj');
    expect(parseDeepLink(`xdt-maker://project/${encoded}`)).toEqual({
      type: 'project',
      workingDir: 'C:\\Some Path\\proj',
    });
  });

  it('builds project links with RFC 3986 strict encoding and round-trips (review P2)', () => {
    // encodeURIComponent 放行 `!'()*`,含裸括号 / 引号的链接会被粘贴 /
    // linkify 的文本白名单拒绝或截断——builder 必须把这五个字符也转 %XX。
    const link = buildProjectDeepLink("/tmp/foo (copy)'s*!");
    expect(link).not.toMatch(/[!'()*]/);
    expect(parseDeepLink(link)).toEqual({
      type: 'project',
      workingDir: "/tmp/foo (copy)'s*!",
    });
  });

  it('returns null for non-xdt-maker schemes', () => {
    expect(parseDeepLink('https://example.com')).toBeNull();
    expect(parseDeepLink('')).toBeNull();
  });

  it('returns null for unknown type', () => {
    expect(parseDeepLink('xdt-maker://unknown/x')).toBeNull();
  });

  it('returns null when value is empty', () => {
    expect(parseDeepLink('xdt-maker://session/')).toBeNull();
  });

  it('parses session payload with message anchor', () => {
    expect(parseDeepLink('xdt-maker://session/abc-123?message=client-9')).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'client-9',
    });
    expect(parseDeepLink(buildSessionMessageDeepLink('abc-123', 'client/9'))).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'client/9',
    });
  });

  it('carries the device of a device-frozen link when routing a click', () => {
    // 远程会话深链带 `?device=`(renderer 生成);#7115 起 main 端把它一并解析出来,
    // 不拖累 session / message 解析。
    expect(parseDeepLink(buildSessionDeepLink('abc-123', { deviceId: 'dev-1' }))).toEqual({
      type: 'session',
      id: 'abc-123',
      deviceId: 'dev-1',
    });
    expect(
      parseDeepLink(buildSessionMessageDeepLink('abc-123', 'm1', { deviceId: 'dev-1' })),
    ).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'm1',
      deviceId: 'dev-1',
    });
  });

  it('ignores empty or malformed message anchor but keeps session id', () => {
    expect(parseDeepLink('xdt-maker://session/abc-123?message=')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
    // 非法 % 序列:锚点作废,sessionId 不受拖累
    expect(parseDeepLink('xdt-maker://session/abc-123?message=%E4%ZZ')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
    // 其它 query 参数忽略(向前兼容)
    expect(parseDeepLink('xdt-maker://session/abc-123?foo=bar&message=m1')).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'm1',
    });
  });

  it('keeps project query-stripping behavior unchanged', () => {
    expect(parseDeepLink('xdt-maker://project/dir?message=x')).toEqual({
      type: 'project',
      workingDir: 'dir',
    });
  });

  it('parses focus payload regardless of source value', () => {
    expect(parseDeepLink('xdt-maker://focus/google-auth')).toEqual({ type: 'focus' });
    expect(parseDeepLink(buildFocusDeepLink('google-auth'))).toEqual({ type: 'focus' });
  });

  it('returns null for focus without a source value', () => {
    expect(parseDeepLink('xdt-maker://focus/')).toBeNull();
  });
});

// 多 scheme 收敛:解析 kwork 主 + 历史 cindy / xdt-maker 都认,
// 生成一律主 scheme kwork://。上面的 xdt-maker:// 用例即历史 scheme 回归。
describe('kwork primary + legacy cindy / xdt-maker', () => {
  it('parses legacy cindy:// links for every payload type', () => {
    expect(parseDeepLink('cindy://session/abc-123')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
    expect(parseDeepLink('cindy://session/abc-123?message=client-9')).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'client-9',
    });
    expect(parseDeepLink(`cindy://project/${encodeURIComponent('C:\\Some Path\\proj')}`)).toEqual({
      type: 'project',
      workingDir: 'C:\\Some Path\\proj',
    });
    expect(parseDeepLink('cindy://focus/google-auth')).toEqual({ type: 'focus' });
    expect(parseDeepLink('cindy://unknown/x')).toBeNull();
    expect(parseDeepLink('cindy://session/')).toBeNull();
  });

  it('parses primary-scheme kwork:// links for every payload type', () => {
    expect(parseDeepLink('kwork://session/abc-123')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
    expect(parseDeepLink('kwork://session/abc-123?message=client-9')).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'client-9',
    });
    expect(parseDeepLink(`kwork://project/${encodeURIComponent('C:\Some Path\proj')}`)).toEqual({
      type: 'project',
      workingDir: 'C:\Some Path\proj',
    });
    expect(parseDeepLink('kwork://focus/google-auth')).toEqual({ type: 'focus' });
    expect(parseDeepLink('kwork://focus/google-auth')).toEqual({ type: 'focus' });
    expect(parseDeepLink('kwork://unknown/x')).toBeNull();
    expect(parseDeepLink('kwork://session/')).toBeNull();
  });

  it('generates all builders with the primary kwork:// scheme', () => {
    expect(DEEP_LINK_PROTOCOL).toBe('kwork');
    expect(buildSessionDeepLink('abc-123')).toBe('kwork://session/abc-123');
    expect(buildSessionMessageDeepLink('abc-123', 'm1')).toBe(
      'kwork://session/abc-123?message=m1',
    );
    expect(buildProjectDeepLink('/tmp/x')).toBe('kwork://project/%2Ftmp%2Fx');
    expect(buildFocusDeepLink('google-auth')).toBe('kwork://focus/google-auth');
  });
});

describe('findDeepLinkInArgv', () => {
  it('returns the last xdt-maker URL in argv', () => {
    expect(
      findDeepLinkInArgv(['electron.exe', '--flag', 'xdt-maker://session/a']),
    ).toBe('xdt-maker://session/a');
  });

  it('returns null when no xdt-maker URL present', () => {
    expect(findDeepLinkInArgv(['electron.exe', '--flag'])).toBeNull();
  });

  it('accepts both cindy and legacy xdt-maker schemes in argv', () => {
    expect(findDeepLinkInArgv(['electron.exe', 'cindy://session/a'])).toBe('cindy://session/a');
    expect(findDeepLinkInArgv(['electron.exe', 'xdt-maker://session/a'])).toBe(
      'xdt-maker://session/a',
    );
  });
});

describe('findOpenFolderInArgv', () => {
  it('parses --open-folder followed by a separate path arg', () => {
    expect(
      findOpenFolderInArgv([
        'electron.exe',
        OPEN_FOLDER_FLAG,
        'C:\\Users\\me\\projects\\foo',
      ]),
    ).toBe('C:\\Users\\me\\projects\\foo');
  });

  it('parses --open-folder=<path> compact form', () => {
    expect(
      findOpenFolderInArgv(['electron.exe', `${OPEN_FOLDER_FLAG}=C:\\Users\\me\\dir`]),
    ).toBe('C:\\Users\\me\\dir');
  });

  it('returns null when flag missing entirely', () => {
    expect(findOpenFolderInArgv(['electron.exe', '--other', 'value'])).toBeNull();
  });

  it('returns null when --open-folder is the very last arg (no value)', () => {
    expect(findOpenFolderInArgv(['electron.exe', OPEN_FOLDER_FLAG])).toBeNull();
  });

  it('returns null when --open-folder= has empty value', () => {
    expect(findOpenFolderInArgv(['electron.exe', `${OPEN_FOLDER_FLAG}=`])).toBeNull();
  });

  it('recovers when Electron second-instance argv interleaves Chromium flags before the folder path', () => {
    expect(
      findOpenFolderInArgv([
        'xdt-maker.exe',
        OPEN_FOLDER_FLAG,
        '--allow-file-access-from-files',
        '--enable-features=SharedArrayBuffer',
        'C:\\Users\\me\\Downloads\\temp',
      ]),
    ).toBe('C:\\Users\\me\\Downloads\\temp');
  });

  it('ignores Windows Chromium slash switches when recovering folder path', () => {
    expect(
      findOpenFolderInArgv([
        'xdt-maker.exe',
        OPEN_FOLDER_FLAG,
        '/prefetch:1',
        'C:\\Users\\me\\Downloads\\temp',
      ]),
    ).toBe('C:\\Users\\me\\Downloads\\temp');
  });

  it('returns null when only a Windows Chromium slash switch follows --open-folder', () => {
    expect(findOpenFolderInArgv(['xdt-maker.exe', OPEN_FOLDER_FLAG, '/prefetch:1'])).toBeNull();
  });

  it.runIf(process.platform !== 'win32')('keeps POSIX absolute paths while skipping slash switches', () => {
    expect(
      findOpenFolderInArgv([
        'xdt-maker',
        OPEN_FOLDER_FLAG,
        '/prefetch:1',
        '/tmp/xdt-maker-project',
      ]),
    ).toBe('/tmp/xdt-maker-project');
  });

  it('returns the first occurrence (deterministic when caller emits multiple)', () => {
    expect(
      findOpenFolderInArgv([
        OPEN_FOLDER_FLAG,
        'C:\\first\\path',
        OPEN_FOLDER_FLAG,
        'C:\\second\\path',
      ]),
    ).toBe('C:\\first\\path');
  });

  it('handles CJK / spaces in path verbatim (no URL decoding)', () => {
    const path = 'C:\\Users\\张三\\我的 项目';
    expect(findOpenFolderInArgv(['electron.exe', OPEN_FOLDER_FLAG, path])).toBe(
      path,
    );
  });
});

describe('findOpenShareFileInArgv', () => {
  it('parses --open-share-file followed by a .cshare path', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker.exe',
        OPEN_SHARE_FILE_FLAG,
        'C:\\Users\\me\\Downloads\\session.cshare',
      ]),
    ).toBe('C:\\Users\\me\\Downloads\\session.cshare');
  });

  it('parses --open-share-file=<path> compact form for legacy .xdtshare', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker.exe',
        `${OPEN_SHARE_FILE_FLAG}=D:\\shares\\old.xdtshare`,
      ]),
    ).toBe('D:\\shares\\old.xdtshare');
  });

  it('recovers when Electron second-instance argv interleaves Chromium flags before the share file path', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker.exe',
        OPEN_SHARE_FILE_FLAG,
        '--allow-file-access-from-files',
        'D:\\shares\\team.cshare',
      ]),
    ).toBe('D:\\shares\\team.cshare');
  });

  it('returns null when --open-share-file is the very last arg (no value)', () => {
    expect(findOpenShareFileInArgv(['xdt-maker.exe', OPEN_SHARE_FILE_FLAG])).toBeNull();
  });

  it('returns null when --open-share-file= has empty value', () => {
    expect(findOpenShareFileInArgv(['xdt-maker.exe', `${OPEN_SHARE_FILE_FLAG}=`])).toBeNull();
  });

  it('ignores Windows Chromium slash switches when recovering share file path', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker.exe',
        OPEN_SHARE_FILE_FLAG,
        '/prefetch:1',
        'D:\\shares\\team.cshare',
      ]),
    ).toBe('D:\\shares\\team.cshare');
  });

  it('returns null when only a Windows Chromium slash switch follows --open-share-file', () => {
    expect(findOpenShareFileInArgv(['xdt-maker.exe', OPEN_SHARE_FILE_FLAG, '/prefetch:1'])).toBeNull();
  });

  it.runIf(process.platform !== 'win32')('keeps POSIX share file paths while skipping slash switches', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker',
        OPEN_SHARE_FILE_FLAG,
        '/prefetch:1',
        '/tmp/team.cshare',
      ]),
    ).toBe('/tmp/team.cshare');
  });
});
