/**
 * TerminalTabBody —— 一条终端的渲染体（xterm + PTY 桥）。
 *
 * 两种宿主（右栏里的终端面板、底部横条）都用它，所以它只认 `{ state, ctx }`：
 *   - `ctx.patchState` 由宿主注入 —— 右栏那条路走工作区终端 store；
 *   - `tabId` 就是终端行的 id（工作区级，不随对话变）。
 *
 * 生命周期：
 *   1. 首次 mount：从 xtermPool 拿 Terminal 实例 → `terminal.open(slot)` → fit
 *      → state.created === false → IPC create PTY → patchState({ created: true })
 *   2. 用户输入 → xterm onData → IPC.terminal.write(id, data)
 *   3. PTY 输出 → main 推 terminal:data event → preload keyed 路由按 tabId 派发
 *      （E7:只收本终端的帧）→ terminal.write(chunk)
 *   4. PTY 退出 → state.exited 填上 → 渲染 overlay（退出码 / 被平台回收 + Restart）
 *   5. unmount（切页签 / 换宿主）：仅离开 DOM，xterm 实例和 PTY 都保活
 *   6. 真正销毁（用户关掉这条终端）：disposeXterm + IPC.terminal.dispose
 *
 * 退出原因：`state.exited.reason === 'capacity'` 表示平台按上限关掉的（工作区或
 * 账号终端数到顶），文案要区别于「进程已退出」—— 后者读起来像崩溃。
 *
 * resize：ResizeObserver 监听 slot 尺寸 → fitAddon.fit() → 拿 cols/rows → IPC.terminal.resize；
 * `shellVisible`（右栏折叠 ↔ 展开）为 false 时所有 fit 都跳过（含已排队的那一帧）——折叠期间
 * 容器宽度是 0，fit 出来的极窄 cols 推给 PTY 会让输出跟着回绕；从 false 变 true 时补一次
 * fit + resize，不只指望 ResizeObserver 在展开动画里正好踩中一帧。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { RotateCw, AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import type { TabKindHostContext } from '../right-sidebar/types';
import { getOrCreateXterm, type XtermEntry } from './lib/xtermPool';
import { createTerminalFontController } from './lib/terminalFont';
import { useTerminalFontSettings } from './lib/useTerminalFontSettings';
import type {
  TerminalDataEvent,
  TerminalExitEvent,
} from '../../../shared/terminal-bridge';
import type { TerminalState } from './terminalState';

interface Props {
  state: TerminalState;
  ctx: TabKindHostContext;
  active?: boolean;
  /**
   * 整个宿主面板是否可见（右栏折叠 ↔ 展开）。缺省 true —— 底部横条宿主没有这种
   * 「面板本身收起到 0 尺寸但内容仍挂载」的中间态（收起就整体 unmount），只有右栏
   * 宿主会把 RightSidebar 的 `!displayCollapsed` 传下来。
   *
   * 折叠期间容器尺寸是 0，此时算出的 fit 结果（cols/rows）不能信，PTY 保持最后一次
   * 可用尺寸；`false → true` 这一跳在容器重新有了真实尺寸后补一次 fit + 推 resize。
   */
  shellVisible?: boolean;
  /**
   * 终端**成功**退出（码 0）时回调 —— 宿主据此自动关掉这条页签。
   *
   * 传 undefined 就不自动关（保持页签，用户自己处置）：独立子窗口等宿主没有实现
   * 「关掉这一条」的语义时不接这个回调，行为与改造前一致。
   *
   * 只对成功退出触发：非 0 / 被信号杀掉 / 被平台按上限回收的终端留着，页签上显示
   * 退出码（用户口径「失败才留」）——那些情况用户需要看到发生了什么。
   */
  onExitedSuccessfully?: () => void;
}

interface RuntimeError {
  /** i18n key,渲染时 t() 一下。 */
  i18nKey: string;
  detail: string;
}

export function TerminalTabBody({
  state,
  ctx,
  active,
  shellVisible = true,
  onExitedSuccessfully,
}: Props) {
  const { tabId, workdir, remoteHostId, patchState } = ctx;
  const { t } = useTranslation();
  // 回调放进 ref：退出事件订阅只在 mount 时建立（依赖数组里放回调会让每次父组件
  // 重渲染都重订阅一次 IPC）。用户在终端里敲 exit 时，读到的是最新的那个回调。
  const onExitedRef = useRef(onExitedSuccessfully);
  onExitedRef.current = onExitedSuccessfully;
  const { terminalFamily, terminalSize } = useTerminalFontSettings();

  const slotRef = useRef<HTMLDivElement>(null);
  const entryRef = useRef<XtermEntry | null>(null);
  const fontControllerRef = useRef<ReturnType<typeof createTerminalFontController> | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  /** xterm onData 的 disposer,unmount 时解订阅避免内存泄漏。 */
  const onDataDisposerRef = useRef<{ dispose(): void } | null>(null);
  /** 标记本组件实例是否还活着,异步 callback 里检查。 */
  const aliveRef = useRef(true);
  /** 异步回调（ResizeObserver / 排队的 rAF）里读最新可见性，折叠后已排队的 fit 也作废。 */
  const shellVisibleRef = useRef(shellVisible);
  shellVisibleRef.current = shellVisible;

  const [runtimeError, setRuntimeError] = useState<RuntimeError | null>(null);
  const [restarting, setRestarting] = useState(false);

  // ─── 1. xterm DOM 挂载 + IPC data/exit 订阅 ───
  // 用 useLayoutEffect 确保 paint 前 DOM 已经 attach,避免首帧空白
  useLayoutEffect(() => {
    aliveRef.current = true;
    const slot = slotRef.current;
    if (!slot) return;

    const entry = getOrCreateXterm(tabId);
    entryRef.current = entry;

    // 首次 open 把 xterm DOM 绑到 slot。之后 mount(同 tab 切走再切回)需要把
    // xterm 内部的 root element 重新 append 到当前 slot —— xterm 自己不维护
    // pool DOM,我们手动处理。
    const rootEl = (entry.terminal.element as HTMLElement | undefined);
    if (rootEl && rootEl.parentElement !== slot) {
      slot.appendChild(rootEl);
    } else if (!rootEl) {
      entry.terminal.open(slot);
    }

    // 订阅 xterm 用户输入 → 推给 main
    onDataDisposerRef.current = entry.terminal.onData((data: string) => {
      void window.electronAPI.terminal.write(tabId, data).catch((err) => {
        console.warn('[terminal] write failed', err);
      });
    });

    // 订阅 main 推过来的 PTY 输出 / 退出。preload 是 keyed 路由(E7):按 tabId
    // 订阅,回调只收命中本终端的帧 —— 隐藏 tab 的 xterm.write 照常走解析 +
    // scrollback(数据到达语义不变,改的只是分发)。
    const offData = window.electronAPI.terminal.onData(tabId, (data: TerminalDataEvent) => {
      if (!aliveRef.current) return;
      entry.terminal.write(data.chunk);
    });
    const offExit = window.electronAPI.terminal.onExit(tabId, (ex: TerminalExitEvent) => {
      if (!aliveRef.current) return;
      patchState({ exited: ex.exit });
      // 成功退出（码 0、非被信号杀、非平台回收）自动关页签 —— 「失败才留」。
      // 非 0 的留在原地，页签上带退出码，用户能看到刚才那条命令是怎么挂的。
      if (isCleanSuccess(ex.exit)) onExitedRef.current?.();
    });

    fontControllerRef.current = createTerminalFontController(
      entry.terminal,
      () => activeRef.current !== false && shellVisibleRef.current && hasSize(slot),
      () => fitAndPushSize(entry, tabId, slot),
    );

    // 折叠侧栏或隐藏页签时保留最后可用尺寸，恢复可见后再测量。
    if (activeRef.current !== false && shellVisibleRef.current) fitNow(entry, slot);

    return () => {
      aliveRef.current = false;
      fontControllerRef.current?.dispose();
      fontControllerRef.current = null;
      onDataDisposerRef.current?.dispose();
      onDataDisposerRef.current = null;
      offData();
      offExit();
      // xterm 实例和 PTY 都保活,这里仅 detach DOM 不 dispose
    };
  }, [tabId, patchState]);

  // Font changes are independent from the DOM/PTY lifecycle and never focus the terminal.
  useEffect(() => {
    fontControllerRef.current?.update({ terminalFamily, terminalSize });
  }, [terminalFamily, terminalSize, tabId, patchState]);

  // ─── 2. PTY 创建 / 跨窗口 re-attach ───
  // 两种进入条件:
  //   a) state.created === false:首次创建 PTY
  //   b) state.created === true 但本 renderer 的 xterm entry 从未 attach 过
  //      (entry.ptyAttached === false):侧边栏宿主在"内嵌 ↔ 独立子窗口"间迁移,
  //      PTY 在 main 仍活着但输出 sink 绑在旧窗口的 webContents 上。
  //      ptyManager.create 是幂等 attach、可换 owner —— 再调一次把 sink 切到本窗口,
  //      输入输出即恢复(xterm scrollback 是 per-renderer 的,迁移后丢失可接受)。
  useEffect(() => {
    if (restarting) return;
    const entry = entryRef.current;
    if (!entry) return;
    if (state.created && entry.ptyAttached) return;
    const isReattach = state.created;
    let cancelled = false;
    const { cols, rows } = entry.lastSize;
    // AWB: workdir is logical (`awb://name`); main opens WS /term with that workspace.
    // Local: workdir must be a real filesystem path for node-pty cwd.
    const fallbackCwd = workdir || (typeof process !== 'undefined' && process.env?.HOME) || '/';
    void window.electronAPI.terminal
      .create({
        id: tabId,
        cwd: fallbackCwd,
        cols,
        rows,
        remoteHostId: remoteHostId ?? null,
        // 不传 shellPref → main 端读取 Settings 中持久化的默认 shell（本机路径）。
      })
      .then((result) => {
        if (cancelled || !aliveRef.current) return;
        entry.ptyAttached = true;
        // A font can finish loading while create is in flight. Ensure the PTY
        // receives the final dimensions even if the earlier resize arrived too soon.
        if (entry.lastSize.cols !== cols || entry.lastSize.rows !== rows) {
          void window.electronAPI.terminal
            .resize(tabId, entry.lastSize.cols, entry.lastSize.rows)
            .catch(() => undefined);
        }
        // re-attach 路径不重复 patchState —— 持久化字段没变,写一遍只是无谓 IPC。
        if (!isReattach) {
          patchState({
            created: true,
            shellId: result.shellId,
            shellDisplayName: result.shellDisplayName,
            exited: null,
          });
        }
        setRuntimeError(null);
      })
      .catch(async (err: unknown) => {
        if (cancelled || !aliveRef.current) return;
        // main 里还留着**已退出**的同 id 会话（app 里的 PTY 活得比 renderer 长：
        // HMR / 窗口重载 / 渲染进程崩溃恢复后，本窗口的 ptyAttached 与持久化的
        // created 都对不上真实状态）。此时 create 必然被拒，但用户的诉求只是
        // 「给我一个能用的终端」—— 原地换一条新 PTY 即可，不要弹「无法启动终端」。
        if (isExitedSessionConflict(err)) {
          try {
            const result = await window.electronAPI.terminal.restart(tabId);
            if (cancelled || !aliveRef.current) return;
            entry.ptyAttached = true;
            patchState({
              created: true,
              exited: null,
              shellId: result.shellId,
              shellDisplayName: result.shellDisplayName,
            });
            setRuntimeError(null);
            return;
          } catch (restartErr) {
            if (cancelled || !aliveRef.current) return;
            setRuntimeError(parseError(restartErr));
            return;
          }
        }
        setRuntimeError(parseError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [state.created, restarting, tabId, workdir, remoteHostId, patchState]);

  // ─── 3. ResizeObserver → fit → IPC resize ───
  useEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const ro = new ResizeObserver(() => {
      const entry = entryRef.current;
      if (!entry || !aliveRef.current || !shellVisibleRef.current || activeRef.current === false || !hasSize(slot)) return;
      if (!fontControllerRef.current?.flush()) fitAndPushSize(entry, tabId, slot);
    });
    ro.observe(slot);
    return () => ro.disconnect();
  }, [tabId]);

  // ─── 4. active 切换时 fit + focus(避免后台 layout 抖动)───
  useEffect(() => {
    if (!active || !shellVisibleRef.current) return;
    const entry = entryRef.current;
    if (!entry) return;
    // 切到本 tab 时 fit 一下,因为后台 tab 的 layout 可能没跟上侧栏宽度变化
    const frame = requestAnimationFrame(() => {
      const slot = slotRef.current;
      if (!aliveRef.current || entryRef.current !== entry || !shellVisibleRef.current || activeRef.current === false || !slot || !hasSize(slot)) return;
      if (!fontControllerRef.current?.flush()) fitAndPushSize(entry, tabId, slot);
      entry.terminal.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, tabId]);

  // ─── 4.1 shellVisible 从收起变展开时补一次 fit(不 focus)───
  // 右栏折叠时宽度是 0，容器仍挂着（不 unmount），折叠期间的 fit 全部跳过；展开动画
  // 走 CSS width transition，理论上 ResizeObserver 该跟着多次触发，但终端创建于折叠
  // 期间时曾观察到没有自动纠正、要手动拖一下面板才恢复（用户实测）。这里补一次显式触发，不依赖 ResizeObserver 是否踩中最终帧。不带
  // focus：单纯展开侧栏不该把键盘焦点从聊天输入框抢走，只有用户主动切到本 tab
  // （上面的 active 分支）才该抢。折叠期间改的字体也在这里补上。
  useEffect(() => {
    if (!active || !shellVisible) return;
    const entry = entryRef.current;
    if (!entry) return;
    const frame = requestAnimationFrame(() => {
      const slot = slotRef.current;
      if (!aliveRef.current || entryRef.current !== entry || !shellVisibleRef.current || !slot || !hasSize(slot)) return;
      if (!fontControllerRef.current?.flush()) fitAndPushSize(entry, tabId, slot);
    });
    return () => cancelAnimationFrame(frame);
  }, [shellVisible, active, tabId]);

  // ─── 5. Restart 按钮 handler ───
  const onRestart = useCallback(async () => {
    if (restarting) return;
    const entry = entryRef.current;
    setRestarting(true);
    setRuntimeError(null);
    try {
      const result = await window.electronAPI.terminal.restart(tabId);
      if (!aliveRef.current) return;
      // The exited PTY ignored font-driven resizes. Restart uses its old grid,
      // so resend the latest usable size even when the renderer has not changed.
      // Do not measure a hidden or collapsed panel just to synchronize restart.
      if (entry && entryRef.current === entry) {
        const { cols, rows } = entry.lastSize;
        if (Number.isFinite(cols) && Number.isFinite(rows) && cols > 0 && rows > 0) {
          void window.electronAPI.terminal.resize(tabId, cols, rows).catch(() => undefined);
        }
      }
      patchState({
        created: true,
        shellId: result.shellId,
        shellDisplayName: result.shellDisplayName,
        exited: null,
      });
      // xterm 自身的 scrollback 保留;新 PTY 输出会继续 append
    } catch (err) {
      if (!aliveRef.current) return;
      setRuntimeError(parseError(err));
    } finally {
      if (aliveRef.current) setRestarting(false);
    }
  }, [restarting, tabId, patchState]);

  // 渲染:slot 撑满,exited / runtimeError 在上面叠一层 overlay
  return (
    <div className="relative h-full w-full bg-[var(--surface)]">
      <div ref={slotRef} className="absolute top-2 bottom-0 left-2 right-2" />
      {state.exited != null && !runtimeError && (
        <ExitedOverlay
          exit={state.exited}
          restarting={restarting}
          onRestart={onRestart}
          t={t}
        />
      )}
      {runtimeError != null && (
        <ErrorOverlay
          message={t(runtimeError.i18nKey, { detail: runtimeError.detail })}
          restarting={restarting}
          onRetry={onRestart}
          t={t}
        />
      )}
    </div>
  );
}

// ───────── helpers ─────────

function hasSize(slot: HTMLElement): boolean {
  return slot.clientWidth > 0 && slot.clientHeight > 0;
}

function fitNow(entry: XtermEntry, slot: HTMLElement): void {
  if (!hasSize(slot)) return;
  try {
    entry.fitAddon.fit();
    entry.lastSize = { cols: entry.terminal.cols, rows: entry.terminal.rows };
  } catch {
    /* slot 可能还没尺寸,忽略 */
  }
}

function fitAndPushSize(entry: XtermEntry, tabId: string, slot: HTMLElement): void {
  if (!hasSize(slot)) return;
  try {
    entry.fitAddon.fit();
  } catch {
    return;
  }
  const cols = entry.terminal.cols;
  const rows = entry.terminal.rows;
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;
  if (cols === entry.lastSize.cols && rows === entry.lastSize.rows) return;
  entry.lastSize = { cols, rows };
  // create/reattach will reconcile these dimensions once it has an owner.
  if (!entry.ptyAttached) return;
  void window.electronAPI.terminal.resize(tabId, cols, rows).catch(() => {
    /* 已 disposed 的 session 静默忽略 */
  });
}

/**
 * `ptyManager.create` 在「同 id 已存在但已退出」时抛的错（main 侧原文：
 * `terminal session already exists (exited): <id>`）。判据只看这半句，
 * 不依赖错误码 —— 该错误经 IPC 出来后 code 一律是 TERMINAL_SPAWN_FAILED。
 */
function isExitedSessionConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /already exists\s*\(exited\)/i.test(message);
}

/**
 * 「干净地跑完了」—— 自动关页签的判据。
 *
 * 三个条件缺一不可：退出码是 0、没有信号、不是平台回收。后两个都排除掉是因为
 * 它们不是用户"跑完了"，而是"被打断了"：被 kill 的终端（信号非空）要留着看最后
 * 停在哪，被平台按上限回收的（reason='capacity'）更要留着——否则用户会以为是自己
 * 敲了 exit，而其实是平台把它拿走了。
 */
function isCleanSuccess(exit: {
  code: number | null;
  signal: string | null;
  reason?: string | null;
}): boolean {
  return exit.code === 0 && (!exit.signal || exit.signal === '0') && !exit.reason;
}

function parseError(err: unknown): RuntimeError {
  const message = err instanceof Error ? err.message : String(err);
  if (/TERMINAL_SHELL_NOT_FOUND/.test(message)) {
    return { i18nKey: 'rightSidebar.terminal.shellNotFound', detail: message };
  }
  if (/TERMINAL_SPAWN_FAILED/.test(message)) {
    return { i18nKey: 'rightSidebar.terminal.spawnFailed', detail: message };
  }
  return { i18nKey: 'rightSidebar.terminal.spawnFailed', detail: message };
}

function ExitedOverlay({
  exit,
  restarting,
  onRestart,
  t,
}: {
  exit: { code: number | null; signal: string | null; reason?: string | null };
  restarting: boolean;
  onRestart: () => void;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  // 平台主动关的（数量到顶被 LRU 淘汰）不能报成「进程已退出」—— 那读起来是崩溃，
  // 用户会去找自己的命令哪里错了。这里单独给一句说明它为什么没了。
  const message =
    exit.reason === 'capacity'
      ? t('rightSidebar.terminal.reclaimedByCapacity')
      : exit.signal && exit.signal !== '0'
        ? t('rightSidebar.terminal.processKilled', { signal: exit.signal })
        : t('rightSidebar.terminal.processExited', { code: exit.code ?? 0 });
  return (
    <div className="pointer-events-none absolute inset-0 flex items-end justify-center pb-6">
      <div className="pointer-events-auto flex items-center gap-3 rounded-md border border-white/15 bg-black/80 px-4 py-2 text-sm text-white shadow-lg backdrop-blur">
        <span>{message}</span>
        <button
          type="button"
          onClick={onRestart}
          disabled={restarting}
          className="inline-flex items-center gap-1 rounded border border-white/20 px-2 py-0.5 text-xs hover:bg-white/10 disabled:opacity-50"
        >
          <Spinner icon={RotateCw} size={12} spinning={restarting} />
          {t('rightSidebar.terminal.restart')}
        </button>
      </div>
    </div>
  );
}

function ErrorOverlay({
  message,
  restarting,
  onRetry,
  t,
}: {
  message: string;
  restarting: boolean;
  onRetry: () => void;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div className="pointer-events-auto flex max-w-[90%] flex-col items-center gap-2 rounded-md border border-white/15 bg-black/80 px-4 py-3 text-sm text-white shadow-lg backdrop-blur">
        <div className="flex items-center gap-2 text-red-300">
          <AlertTriangle size={14} />
          <span>{message}</span>
        </div>
        <button
          type="button"
          onClick={onRetry}
          disabled={restarting}
          className="inline-flex items-center gap-1 rounded border border-white/20 px-2 py-0.5 text-xs hover:bg-white/10 disabled:opacity-50"
        >
          <Spinner icon={RotateCw} size={12} spinning={restarting} />
          {t('rightSidebar.terminal.restart')}
        </button>
      </div>
    </div>
  );
}
