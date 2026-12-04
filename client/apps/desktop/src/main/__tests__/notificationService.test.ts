/**
 * notificationService.test.ts
 * ---------------------------------------------------------------------------
 * 钉死 IPC `notification:show-session-event` 的 channels 分发契约:
 *   1. payload.channels 缺省 → 只走角落角色 (防御未来新增 invoke 调用方
 *      误以为 channels 必填; 当前唯一 invoke 调用方 CCAgentSidebarUpper.tsx
 *      总是显式传 channels)
 *   2. { desktop:true, feishu:false } → 同上
 *   3. { desktop:false, feishu:true } → 不出角色,只发飞书
 *   4. { desktop:true, feishu:true } → 角色 + 飞书
 *   5. feishu:true 但 ownerOpenId === null → 不调 sendMarkdownText,只 warn
 *   6. sendMarkdownText 抛错 → handler 不冒泡 (resolve),不影响桌面分支
 *
 * 主要回归风险:
 *   - 改坏 channels 兼容性默认 → 后续任何不传 channels 的调用方会静默失效
 *   - 飞书分支抛错冒泡 → renderer invoke 会 reject,污染调用方
 *
 * Scheduler 不经过这个 IPC handler，而是直接调用导出的 main 进程入口；
 * 它的终态映射由 scheduler-host/__tests__/notifier.test.ts 单独覆盖。
 *
 * mock 策略参考 lifecycle.test.ts: vi.mock('electron') 喂最小桩。
 */
// Modified by the Kwork project.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type IpcHandler = (event: unknown, payload: unknown) => Promise<void> | void;

// 捕获被注册的 IPC handlers。每个用例 freshModule 后重置。
const registeredHandlers = new Map<string, IpcHandler>();

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    on: vi.fn(),
    focus: vi.fn(),
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredHandlers.set(channel, handler);
    },
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

// 安静化 logger,同时给某些用例验 warn 调用次数。
const warn = vi.fn();
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn,
    error: vi.fn(),
  }),
}));

const markSessionNeedsAttention = vi.fn();
vi.mock('../appBadgeService', () => ({
  markSessionNeedsAttention,
}));

// mobile 通道:真实实现在 device-link host(依赖 electron/ws/authManager 全家桶),
// 这里只验分发契约 —— channels.mobile === true 才调用。
const sendMobileSessionNotify = vi.fn(() => true);
// 链路代次:handler 在任何 await 之前捕获并随 payload 透传(真实的过期丢弃逻辑在
// device-link 侧,这里只验「捕获时机 + 透传」契约)。
const getMobileNotifyGeneration = vi.fn(() => 7);
vi.mock('../device-link', () => ({
  sendMobileSessionNotify,
  getMobileNotifyGeneration,
}));

// mobile 正文素材:最近一条 assistant 内容(真实实现走 localDb)。默认空 = 无摘要,
// 既有用例的调用断言不带 detail;内容用例单独 mockResolvedValueOnce。
const latestMessageText = vi.fn<
  (sessionId: string, role: string) => Promise<string>
>(async () => '');
vi.mock('../localDb/latestMessageText', () => ({
  latestMessageText: (sessionId: string, role: string) => latestMessageText(sessionId, role),
}));
const drainPersistQueue = vi.fn((): Promise<void> => Promise.resolve());
vi.mock('../messagePersistBroadcaster', () => ({
  drainPersistQueue: () => drainPersistQueue(),
}));

const showSessionChibiToast = vi.fn();
const setChibiToastPalette = vi.fn();
vi.mock('../sessionChibiToast', () => ({
  showSessionChibiToast: (...args: unknown[]) => showSessionChibiToast(...args),
  setChibiToastPalette: (...args: unknown[]) => setChibiToastPalette(...args),
  closeSessionChibiToast: vi.fn(),
  sessionEventKindToChibiVisual: (kind: string) =>
    kind === 'done' ? 'success' : kind === 'error' ? 'failure' : 'neutral',
}));

const isFocusedAppContentWindow = vi.fn((..._args: unknown[]) => false);
vi.mock('../windowFocusClassifier', () => ({
  isFocusedAppContentWindow: (...args: unknown[]) => isFocusedAppContentWindow(...args),
}));

interface FakeFeishuIM {
  getOwnerOpenId: ReturnType<typeof vi.fn>;
  sendMarkdownText: ReturnType<typeof vi.fn>;
}

function makeFeishuIm(ownerOpenId: string | null): FakeFeishuIM {
  return {
    getOwnerOpenId: vi.fn(() => ownerOpenId),
    sendMarkdownText: vi.fn(async () => ({ messageId: 'msg-1' })),
  };
}

// notificationService 在顶层做 IIFE / module state, 每个用例都拿一份新的。
async function freshService() {
  vi.resetModules();
  registeredHandlers.clear();
  warn.mockClear();
  markSessionNeedsAttention.mockClear();
  sendMobileSessionNotify.mockClear();
  getMobileNotifyGeneration.mockClear();
  latestMessageText.mockClear();
  drainPersistQueue.mockClear();
  showSessionChibiToast.mockClear();
  setChibiToastPalette.mockClear();
  isFocusedAppContentWindow.mockReset();
  isFocusedAppContentWindow.mockReturnValue(false);
  const service = await import('../notificationService');
  const { setMainLocale } = await import('../i18n');
  // 既有分发断言以简中为基准；需要验证其它语言的用例会在调用前显式切换。
  setMainLocale('zh-CN');
  return service;
}

/** 大多数用例不关心来源：没写 project 的按「不在项目下」（null）发 */
async function invokeHandler(payload: unknown): Promise<void> {
  const handler = registeredHandlers.get('notification:show-session-event');
  if (!handler) throw new Error('handler not registered');
  const withProject = payload && typeof payload === 'object' && !('project' in payload) ? { project: null, ...payload } : payload;
  await handler({} as unknown, withProject);
}

/** mobile 分支是 fire-and-forget 的独立 async 块;断言它之前先把微任务队列排空。 */
const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const baseDeps = (feishuIm: FakeFeishuIM) => ({
  getWindow: () => null,
  // 实参在主进程是 FeishuIM, 测试里用结构兼容的 fake 就够 — 仅访问
  // getOwnerOpenId / sendMarkdownText 两个方法。
  feishuIm: feishuIm as unknown as Parameters<
    Awaited<ReturnType<typeof freshService>>['initNotificationService']
  >[0]['feishuIm'],
});

describe('notificationService — channels 分发', () => {
  beforeEach(() => {
    // 每个用例重新注册 handler,避免相互污染。
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('同步并校验角落角色三档', async () => {
    const {
      getChibiNotifyMode,
      getChibiToastEnabled,
      shouldDispatchDesktopSessionEvent,
      initNotificationService,
    } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    const chibiHandler = registeredHandlers.get('notification:set-chibi-mode');
    expect(chibiHandler).toBeDefined();

    expect(getChibiNotifyMode()).toBe('always');
    expect(getChibiToastEnabled()).toBe(true);
    expect(shouldDispatchDesktopSessionEvent()).toBe(true);

    await chibiHandler?.({}, 'off');
    expect(getChibiNotifyMode()).toBe('off');
    expect(getChibiToastEnabled()).toBe(false);
    expect(shouldDispatchDesktopSessionEvent()).toBe(false);

    expect(() => chibiHandler?.({}, false)).toThrow(
      'notification chibi mode must be always, unfocused, or off',
    );
  });

  it('始终弹出模式下前台也出角落角色', async () => {
    const { initNotificationService } = await freshService();
    const focusedHost = {
      isDestroyed: () => false,
      isFocused: () => true,
      isFullScreen: () => false,
      isSimpleFullScreen: () => false,
      isMaximized: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 1024, height: 768 }),
    };
    initNotificationService({
      ...baseDeps(makeFeishuIm('ou_owner')),
      getWindow: () => focusedHost as never,
    });

    await invokeHandler({ sessionId: 's1', title: 'Hello', kind: 'done' });

    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Hello',
        kind: 'done',
      }),
    );
  });

  it('仅失焦模式下前台不出角落角色', async () => {
    const { initNotificationService } = await freshService();
    const focusedHost = { isDestroyed: () => false, isFocused: () => true, isVisible: () => true, isMinimized: () => false };
    initNotificationService({
      ...baseDeps(makeFeishuIm('ou_owner')),
      getWindow: () => focusedHost as never,
    });
    const chibiHandler = registeredHandlers.get('notification:set-chibi-mode');
    await chibiHandler?.({}, 'unfocused');

    await invokeHandler({ sessionId: 's1', title: 'Hello', kind: 'done' });

    expect(showSessionChibiToast).not.toHaveBeenCalled();
    expect(markSessionNeedsAttention).toHaveBeenCalledWith('s1');
  });

  it('桌面通道默认只出角落角色', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));

    await invokeHandler({ sessionId: 's1', title: 'Hello', kind: 'done' });

    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Hello',
        body: '已完成 ✓',
        kind: 'done',
      }),
    );
  });

  it('关掉角落角色后桌面通道不再出角色', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    const chibiHandler = registeredHandlers.get('notification:set-chibi-mode');

    await chibiHandler?.({}, 'off');
    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'error',
      channels: { desktop: true },
    });
    expect(showSessionChibiToast).not.toHaveBeenCalled();

    showSessionChibiToast.mockClear();
    await chibiHandler?.({}, 'always');
    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'needs-reply',
      channels: { desktop: true },
    });
    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'needs-reply',
        body: '需要你回复',
      }),
    );
  });

  it('payload.channels 缺省 → 仅角落角色 (默认契约,防御漏传)', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({ sessionId: 's1', title: 'Hello', kind: 'done' });

    expect(showSessionChibiToast).toHaveBeenCalledTimes(1);
    expect(markSessionNeedsAttention).toHaveBeenCalledWith('s1');
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
  });

  it('payload 运行时校验:非法 kind / 超长 title / 空 sessionId 直接 reject,不进任何通道', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    const invalids = [
      { sessionId: '', title: 'x', kind: 'done' },
      { sessionId: 's1', title: 'x', kind: 'pwned' },
      { sessionId: 's1', title: 'x'.repeat(1025), kind: 'done' },
      { sessionId: 's1', title: 'x', kind: 'done', channels: 'all' },
      { sessionId: 's1', title: 'x', kind: 'done', project: 5 },
      { sessionId: 's1', title: 'x', kind: 'done', project: 'x'.repeat(513) },
      null,
    ];
    for (const payload of invalids) {
      await expect(invokeHandler(payload)).rejects.toThrow('invalid session event payload');
    }
    expect(showSessionChibiToast).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(markSessionNeedsAttention).not.toHaveBeenCalled();
  });

  it('mobile 通道同步抛错不 reject invoke,飞书分支照常执行', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));
    sendMobileSessionNotify.mockImplementationOnce(() => {
      throw new Error('ws send failed');
    });

    await expect(
      invokeHandler({
        sessionId: 's1',
        title: 'Hello',
        kind: 'done',
        channels: { desktop: false, feishu: true, mobile: true },
      }),
    ).resolves.toBeUndefined();
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    // 把 fire-and-forget 块跑完:消费掉 mockImplementationOnce 的抛错,不泄漏到后续用例。
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
  });

  it('持久化队列挂死时不阻塞 invoke 与飞书分支(mobile 摘要 fire-and-forget)', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));
    // 队列 pending 不 resolve —— 模拟别的会话慢写入长期占住全局队列。
    drainPersistQueue.mockReturnValueOnce(new Promise<void>(() => {}));

    await expect(
      invokeHandler({
        sessionId: 's1',
        title: 'Hello',
        kind: 'done',
        channels: { desktop: false, feishu: true, mobile: true },
      }),
    ).resolves.toBeUndefined();
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    // mobile 发送仍卡在队列上,不应已触发
    await flushAsync();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
  });

  it('channels.mobile === true → 调用手机推送分发(标题兜底后的 safeTitle)', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'needs-reply',
      channels: { desktop: false, feishu: false, mobile: true },
    });

    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 's1',
      title: 'Hello',
      kind: 'needs-reply',
      generation: 7,
    });
    expect(showSessionChibiToast).not.toHaveBeenCalled();
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    // 桌面/飞书都关时 mobile 通道仍走,且角标照常标记
    expect(markSessionNeedsAttention).toHaveBeenCalledWith('s1');
  });

  it('mobile 正文带最近 assistant 内容;error 终态不取(无可靠错误正文来源)', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));

    latestMessageText.mockResolvedValueOnce('修好了,共改了 3 个文件。');
    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: false, feishu: false, mobile: true },
    });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      generation: 7,
      detail: '修好了,共改了 3 个文件。',
    });

    sendMobileSessionNotify.mockClear();
    latestMessageText.mockClear();
    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'error',
      channels: { desktop: false, feishu: false, mobile: true },
    });
    await flushAsync();
    expect(latestMessageText).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 's1',
      title: 'Hello',
      kind: 'error',
      generation: 7,
    });
  });

  it('链路代次在 await 之前捕获:等待队列期间换号,透传的仍是发起时的代次', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    // 发起时代次 1;drain 结束后(模拟登出/换号已发生)当前代次已是 7(默认实现)。
    getMobileNotifyGeneration.mockReturnValueOnce(1);

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: false, feishu: false, mobile: true },
    });
    await flushAsync();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(
      expect.objectContaining({ generation: 1 }),
    );
  });

  it('{ desktop:true, feishu:false } → 仅角落角色', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: true, feishu: false },
    });

    expect(showSessionChibiToast).toHaveBeenCalledTimes(1);
    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Hello',
        body: '已完成 ✓',
        kind: 'done',
      }),
    );
    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
  });

  it('needs-reply kind → 角落角色显示需要你回复', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Needs input',
      kind: 'needs-reply',
      channels: { desktop: true, feishu: false },
    });

    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Needs input',
        body: '需要你回复',
        kind: 'needs-reply',
      }),
    );
  });

  it('{ desktop:false, feishu:true } → 仅飞书,不出角色', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'needs-reply',
      channels: { desktop: false, feishu: true },
    });

    expect(showSessionChibiToast).not.toHaveBeenCalled();
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    // 文案断言 — 锁住对外可见的飞书消息格式,后续如要改文案需主动调整测试。
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      'Kwork · 任务「Hello」需要你回复',
    );
  });

  it('{ desktop:true, feishu:true } → 两条都走', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: true, feishu: true },
    });

    expect(showSessionChibiToast).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      'Kwork · 任务「Hello」已完成 ✓',
    );
  });

  it('error kind → 桌面与飞书都显示执行失败', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Broken model',
      kind: 'error',
      channels: { desktop: true, feishu: true },
    });

    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Broken model',
        body: '执行失败',
        kind: 'error',
      }),
    );
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      'Kwork · 任务「Broken model」执行失败',
    );
  });

  it('zh-TW → 桌面与飞书使用繁中，空标题兜底也跟随当前语言', async () => {
    const { initNotificationService, showDesktopSessionEvent } = await freshService();
    const { setMainLocale } = await import('../i18n');
    const feishuIm = makeFeishuIm('ou_owner');
    initNotificationService(baseDeps(feishuIm));
    setMainLocale('zh-TW');

    await invokeHandler({
      sessionId: 's1',
      title: '整理報告',
      kind: 'needs-reply',
      channels: { desktop: true, feishu: true },
    });

    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '整理報告',
        body: '需要你回覆',
        kind: 'needs-reply',
      }),
    );
    expect(feishuIm.sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      'Kwork · 任務「整理報告」需要你回覆',
    );

    showSessionChibiToast.mockClear();
    showDesktopSessionEvent(() => null, { sessionId: '', title: '', kind: 'error', project: null });
    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '未命名任務',
        body: '執行失敗',
        kind: 'error',
      }),
    );
  });

  it('feishu:true 但 ownerOpenId === null → 不调 sendMarkdownText,warn 一次', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm(null);
    initNotificationService(baseDeps(feishuIm));

    await invokeHandler({
      sessionId: 's1',
      title: 'Hello',
      kind: 'done',
      channels: { desktop: false, feishu: true },
    });

    expect(feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('no bot owner bound');
  });

  it('sendMarkdownText 抛错 → handler 不冒泡,桌面分支仍触发', async () => {
    const { initNotificationService } = await freshService();
    const feishuIm = makeFeishuIm('ou_owner');
    feishuIm.sendMarkdownText.mockRejectedValueOnce(
      Object.assign(new Error('boom'), { response: { status: 400, data: { code: 1 } } }),
    );
    initNotificationService(baseDeps(feishuIm));

    // 必须不 throw —— renderer 那侧 invoke 走 IPC, 抛错会变成 rejection 污染调用方。
    await expect(
      invokeHandler({
        sessionId: 's1',
        title: 'Hello',
        kind: 'done',
        channels: { desktop: true, feishu: true },
      }),
    ).resolves.toBeUndefined();

    expect(showSessionChibiToast).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('feishu sendMarkdownText failed');
  });
});

describe('notificationService — 角落卡片的来源、主题色与 Team 收件箱', () => {
  const host = {
    isDestroyed: () => false,
    isFocused: () => true,
    isFullScreen: () => false,
    isSimpleFullScreen: () => false,
    isMaximized: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1024, height: 768 }),
    focus: vi.fn(),
    moveTop: vi.fn(),
    show: vi.fn(),
    restore: vi.fn(),
    setBounds: vi.fn(),
  };
  const team = (itemId: string) => ({
    itemId,
    spaceName: '演示空间',
    spaceAvatar: '',
    title: '官网改版',
    body: '换了几种办法都没进展',
    kind: 'needs-reply' as const,
  });

  it('Solo 会话第一行是项目名（文件夹图标）；不在项目下写「个人」', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));

    await invokeHandler({ sessionId: 's1', title: 'Hello', kind: 'done', project: 'epm-platform' });
    expect(showSessionChibiToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: { label: 'epm-platform', icon: { kind: 'folder' } } }),
    );
    await invokeHandler({ sessionId: 's1', title: 'Hello', kind: 'done', project: null });
    expect(showSessionChibiToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: { label: '个人', icon: { kind: 'text', text: '个' } } }),
    );
  });

  it('主题色经 IPC 校验后交给 toast；不像颜色的值直接拒', async () => {
    const { initNotificationService } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    const handler = registeredHandlers.get('notification:set-toast-palette')!;
    const palette = {
      surface: '#2c2c2a',
      border: '#3c3c3a',
      shadow: '0 4px 12px rgb(0 0 0 / 0.3)',
      text: '#d4d4d4',
      'text-secondary': '#a3a3a3',
      'text-tertiary': '#737373',
      chip: '#3c3c3a',
    };
    await handler({}, palette);
    expect(setChibiToastPalette).toHaveBeenCalledWith(palette);
    expect(() => handler({}, { ...palette, surface: '#000;}*{display:none' })).toThrow('invalid chibi toast palette');
    expect(setChibiToastPalette).toHaveBeenCalledTimes(1);
  });

  it('Team 收件箱：空间名和头像进第一行，同一条只弹一次，点角色先拉窗口再回调', async () => {
    const { showTeamInboxToast } = await freshService();
    const onActivate = vi.fn();
    expect(showTeamInboxToast(() => host as never, team('tinb_1'), onActivate)).toBe(true);
    expect(showSessionChibiToast).toHaveBeenCalledWith(
      expect.objectContaining({
        source: { label: '演示空间', icon: { kind: 'text', text: '演' } },
        title: '官网改版',
        body: '换了几种办法都没进展',
        kind: 'needs-reply',
      }),
    );
    const { onActivate: activate } = showSessionChibiToast.mock.calls[0][0] as { onActivate: () => void };
    activate();
    expect(host.focus).toHaveBeenCalled();
    expect(onActivate).toHaveBeenCalledTimes(1);

    // 多个窗口 / 重连补发同一条：不再弹
    expect(showTeamInboxToast(() => host as never, team('tinb_1'), onActivate)).toBe(false);
    expect(showSessionChibiToast).toHaveBeenCalledTimes(1);
    // 表情头像直接用
    showTeamInboxToast(() => host as never, { ...team('tinb_2'), spaceAvatar: '🚀' }, onActivate);
    expect(showSessionChibiToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: { label: '演示空间', icon: { kind: 'text', text: '🚀' } } }),
    );
  });

  it('Team 收件箱跟 Solo 同一档：关闭不弹，仅失焦时前台不弹', async () => {
    const { initNotificationService, showTeamInboxToast } = await freshService();
    initNotificationService(baseDeps(makeFeishuIm('ou_owner')));
    const mode = registeredHandlers.get('notification:set-chibi-mode')!;

    await mode({}, 'off');
    expect(showTeamInboxToast(() => host as never, team('tinb_a'), vi.fn())).toBe(false);
    await mode({}, 'unfocused');
    expect(showTeamInboxToast(() => host as never, team('tinb_b'), vi.fn())).toBe(false);
    const away = { ...host, isFocused: () => false };
    expect(showTeamInboxToast(() => away as never, team('tinb_c'), vi.fn())).toBe(true);
    expect(showSessionChibiToast).toHaveBeenCalledTimes(1);
  });

  it('最小化或隐藏的窗口即使还报告焦点，也按后台提示', async () => {
    const { isKworkInForeground } = await freshService();
    const host = { isDestroyed: () => false, isFocused: () => true, isVisible: () => true, isMinimized: () => false };
    expect(isKworkInForeground(() => host as never)).toBe(true);
    expect(isKworkInForeground(() => ({ ...host, isMinimized: () => true }) as never)).toBe(false);
    expect(isKworkInForeground(() => ({ ...host, isVisible: () => false }) as never)).toBe(false);
  });
});
