/**
 * sessionChibiToastReuse.test.ts — E11a chibi toast 单窗口复用。
 *
 * 判据（冻结决策）：
 *   1. 两次 toast 只构造一次 BrowserWindow（壳只 load 一次）；
 *   2. 静态音频资源每类最多读盘一次（base64 缓存）；
 *   3. 展示结束只 hide 不 destroy；destroy 仅发生在退出路径（closeSessionChibiToast）。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  windows: [] as Array<{
    loadURL: ReturnType<typeof vi.fn>;
    showInactive: ReturnType<typeof vi.fn>;
    setAlwaysOnTop: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    setBounds: ReturnType<typeof vi.fn>;
    isDestroyed: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
    webContents: {
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      executeJavaScript: ReturnType<typeof vi.fn>;
    };
  }>,
  soundReads: [] as string[],
}));

vi.mock('electron', () => {
  class FakeBrowserWindow {
    loadURL = vi.fn(async () => undefined);
    showInactive = vi.fn();
    hide = vi.fn();
    destroy = vi.fn();
    setBounds = vi.fn();
    isDestroyed = vi.fn(() => false);
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    setMenu = vi.fn();
    on = vi.fn();
    once = vi.fn();
    webContents = {
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
    };
    constructor() {
      h.windows.push(this as unknown as (typeof h.windows)[number]);
    }
  }
  return {
    BrowserWindow: FakeBrowserWindow,
    app: { getAppPath: () => 'D:\\fake\\app', on: vi.fn() },
    screen: {
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    },
  };
});

vi.mock('node:fs', () => ({
  default: {
    existsSync: () => true,
    readFileSync: (filePath: unknown) => {
      h.soundReads.push(String(filePath));
      return Buffer.from('mp3-bytes');
    },
  },
  existsSync: () => true,
  readFileSync: (filePath: unknown) => {
    h.soundReads.push(String(filePath));
    return Buffer.from('mp3-bytes');
  },
}));

vi.mock('../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

vi.mock('../assets/chibiVisualAssets', () => ({
  getChibiVisualDataUri: (kind: string) => `data:image/png;base64,${kind}`,
}));

vi.mock('../i18n.js', () => ({
  t: (key: string) => (key === 'settings.notifications.sessionEvent.more' ? '另有 {{count}} 条' : key),
}));

import { __testing, closeSessionChibiToast, setChibiToastPalette, showSessionChibiToast } from '../sessionChibiToast';

function show(kind: 'done' | 'error' | 'needs-reply', onActivate: () => void = () => undefined) {
  showSessionChibiToast({
    source: { label: 'epm-platform', icon: { kind: 'folder' } },
    title: `t-${kind}`,
    body: 'body',
    kind,
    getWindow: () => null,
    onActivate,
  });
}

/** 让 loadURL → executeJavaScript → showInactive 的微任务链收敛。 */
async function settlePresentation(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  }
}

beforeEach(() => {
  h.windows.length = 0;
  h.soundReads.length = 0;
  __testing.resetForTest();
  vi.useFakeTimers();
});

afterEach(() => {
  closeSessionChibiToast();
  __testing.resetForTest();
  vi.useRealTimers();
});

describe('session chibi toast window reuse (E11a)', () => {
  it('constructs the toast window once for two consecutive toasts', async () => {
    show('done');
    await settlePresentation();
    show('done');
    await settlePresentation();

    expect(h.windows).toHaveLength(1);
    expect(h.windows[0].loadURL).toHaveBeenCalledTimes(1);
  });

  it('re-asserts always-on-top right before every show on the reused window', async () => {
    show('done');
    await settlePresentation();
    await vi.advanceTimersByTimeAsync(3800 + 250); // 收起
    show('needs-reply');
    await settlePresentation();

    const win = h.windows[0];
    expect(win.showInactive).toHaveBeenCalledTimes(2);
    // 每次 showInactive 之前都刚设过置顶：收起过的窗口在 Windows 上会丢置顶，压在前台主窗口后面
    const tops = win.setAlwaysOnTop.mock.invocationCallOrder;
    for (const showAt of win.showInactive.mock.invocationCallOrder) expect(tops).toContain(showAt - 1);
    expect(win.setAlwaysOnTop).toHaveBeenLastCalledWith(true, 'floating');
  });

  it('reads the same sound file from disk at most once', async () => {
    show('done');
    await settlePresentation();
    show('done');
    await settlePresentation();

    const doneSoundReads = h.soundReads.filter((p) => p.includes('gem-collect.mp3'));
    expect(doneSoundReads).toHaveLength(1);
  });

  it('caches each sound kind independently with one disk read per kind', async () => {
    show('done');
    await settlePresentation();
    show('error');
    await settlePresentation();
    show('done');
    await settlePresentation();

    expect(h.soundReads.filter((p) => p.includes('gem-collect.mp3'))).toHaveLength(1);
    expect(h.soundReads.filter((p) => p.includes('error-buzz.mp3'))).toHaveLength(1);
  });

  it('hides instead of destroying when the toast finishes displaying', async () => {
    show('done');
    await settlePresentation();
    const win = h.windows[0];

    await vi.advanceTimersByTimeAsync(3800 + 250);

    expect(win.hide).toHaveBeenCalled();
    expect(win.destroy).not.toHaveBeenCalled();
    expect(h.windows).toHaveLength(1);
  });

  it('destroys the window only on the quit path', async () => {
    show('done');
    await settlePresentation();
    const win = h.windows[0];

    closeSessionChibiToast();

    expect(win.destroy).toHaveBeenCalledTimes(1);
    // 退出后再来一条 toast：重新懒创建。
    show('done');
    await settlePresentation();
    expect(h.windows).toHaveLength(2);
  });

  it('keeps the click-to-activate path working on the reused window', async () => {
    const onActivate = vi.fn();
    show('done', onActivate);
    await settlePresentation();
    const win = h.windows[0];

    const titleHandler = win.webContents.on.mock.calls.find(
      ([event]) => event === 'page-title-updated',
    )?.[1] as ((...args: unknown[]) => void) | undefined;
    expect(titleHandler).toBeDefined();
    titleHandler?.({}, 'cindy-chibi-activate');

    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(win.hide).toHaveBeenCalled();
  });

  it('fills the card with source, palette and a 「另有 N 条」 count while the previous toast is still up', async () => {
    setChibiToastPalette({
      surface: '#2c2c2a',
      border: '#3c3c3a',
      shadow: '0 4px 12px rgb(0 0 0 / 0.3)',
      text: '#d4d4d4',
      'text-secondary': '#a3a3a3',
      'text-tertiary': '#737373',
      chip: '#3c3c3a',
    });
    show('done');
    await settlePresentation();
    show('error');
    await settlePresentation();
    const executed = () => h.windows[0].webContents.executeJavaScript.mock.calls as unknown as string[][];
    const scripts = executed().map(([script]) => script);
    const payloads = scripts
      .filter((script) => script.startsWith('window.__setToast('))
      .map((script) => JSON.parse(script.slice('window.__setToast('.length, -2)));
    expect(payloads[0]).toMatchObject({
      source: { label: 'epm-platform', icon: { kind: 'folder' } },
      title: 't-done',
      more: '',
      palette: { surface: '#2c2c2a', 'text-tertiary': '#737373' },
    });
    expect(payloads[1]).toMatchObject({ title: 't-error', more: '另有 1 条' });

    // 收起后清零：下一条不再带「另有」
    await vi.advanceTimersByTimeAsync(3800 + 250);
    show('done');
    await settlePresentation();
    const last = executed().at(-1)![0];
    expect(JSON.parse(last.slice('window.__setToast('.length, -2)).more).toBe('');
  });
});
