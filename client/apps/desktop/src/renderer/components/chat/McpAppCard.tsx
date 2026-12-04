// Modified by the Kwork project.
import { observeHostTheme, readHostColorScheme } from '@/kwork-brain/ghostPanelTheme';
import { findMcpAppBackdropColor } from './mcpAppBackdrop';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Maximize2 } from 'lucide-react';
import {
  MCP_APP_MAX_HEIGHT,
  McpAppController,
  McpAppHeightGuard,
  mcpAppFailureKey,
  type AppRpc,
  type AppInvoker,
} from '@cindy/maker-shared/mcp-app-controller';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

const OFFSCREEN_KEEP_MS = 5_000;
const OFFSCREEN_KEEP_LIMIT = 2;
const offscreenViews = new Map<object, () => void>();
const heightByCard = new Map<string, number>();

function hostContext(locale: string, element: HTMLElement, fullscreen: boolean): Record<string, unknown> {
  const style = getComputedStyle(document.documentElement);
  const variable = (name: string) => style.getPropertyValue(name).trim();
  const width = Math.round(element.clientWidth);
  const height = Math.round(element.clientHeight);
  return {
    theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    locale,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform: 'desktop',
    userAgent: 'Kwork',
    deviceCapabilities: {
      touch: navigator.maxTouchPoints > 0,
      hover: matchMedia('(hover: hover)').matches,
    },
    ...(!fullscreen || (width > 0 && height > 0) ? {
      containerDimensions: { width, ...(fullscreen ? { height } : { maxHeight: MCP_APP_MAX_HEIGHT }) },
    } : {}),
    styles: {
      variables: {
        '--color-background-primary': variable('--surface'),
        '--color-background-secondary': variable('--surface-elevated'),
        '--color-background-tertiary': variable('--surface-hover'),
        '--color-text-primary': variable('--text-primary'),
        '--color-text-secondary': variable('--text-secondary'),
        '--color-text-tertiary': variable('--text-tertiary'),
        '--color-border-primary': variable('--border-default'),
        '--color-border-secondary': variable('--border-subtle'),
        '--color-text-danger': variable('--error-fg'),
        '--color-text-warning': variable('--warning-fg'),
        '--font-sans': variable('--font-sans') || style.fontFamily,
        '--font-mono': variable('--font-mono'),
        '--border-radius-md': '8px',
      },
    },
  };
}

interface McpAppCardProps {
  sessionId: string;
  clientId: string;
  title: string;
  customMcpName?: string;
  fallbackText?: string;
}

/** Untrusted HTML always sits across an origin boundary, without Kwork's preload. */
export function McpAppCard({ sessionId, clientId, title, customMcpName, fallbackText }: McpAppCardProps) {
  const { t, i18n } = useTranslation();
  const appTitle = customMcpName || title || t('mcpApps.appName');
  const card = useRef<HTMLDialogElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<McpAppController | undefined>(undefined);
  const updateContextRef = useRef<() => void>(undefined);
  const paintBackdropRef = useRef<() => void>(undefined);
  const retentionKey = useRef({}).current;
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<ReturnType<typeof mcpAppFailureKey>>();
  const [loading, setLoading] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const heightKey = JSON.stringify([sessionId, clientId]);
  const [height, setHeight] = useState(() => heightByCard.get(heightKey) ?? 320);
  const [mode, setMode] = useState<'inline' | 'fullscreen'>('inline');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [border, setBorder] = useState(true);
  const [visible, setVisible] = useState(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible || mode === 'fullscreen';
  const [mounted, setMounted] = useState(false);
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  useEffect(() => {
    // A failed View collapses; observe the card so its retry stays visible.
    const element = card.current;
    if (!element) return;
    let intersecting = false;
    const update = () => {
      const hidden = document.visibilityState === 'hidden';
      if (hidden) {
        for (const release of offscreenViews.values()) release();
      }
      setVisible(intersecting && !hidden);
    };
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = entry.isIntersecting;
      update();
    }, { rootMargin: '80px 0px' });
    observer.observe(element);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  useEffect(() => {
    if (visible || mode === 'fullscreen') {
      const controller = controllerRef.current;
      void controller?.setVisible(true).then(() => {
        if (controller === controllerRef.current) updateContextRef.current?.();
      }).catch(() => {});
      setMounted(true);
      return;
    }
    if (!mounted) return;
    void controllerRef.current?.setVisible(false).catch(() => {});
    const release = () => {
      offscreenViews.delete(retentionKey);
      setMounted(false);
    };
    if (document.visibilityState === 'hidden') {
      release();
      return;
    }
    offscreenViews.set(retentionKey, release);
    if (offscreenViews.size > OFFSCREEN_KEEP_LIMIT) offscreenViews.values().next().value?.();
    const timer = window.setTimeout(release, OFFSCREEN_KEEP_MS);
    return () => {
      offscreenViews.delete(retentionKey);
      window.clearTimeout(timer);
    };
  }, [visible, mode, mounted, retentionKey]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element || !mounted) return;
    let disposed = false;
    let frame: HTMLIFrameElement | undefined;
    let localViewId: string | undefined;
    let initialized = false;
    let handshakeStarted = false;
    let resultDelivered = false;
    let sizeDelivered = false;
    let latestHeight: number | undefined;
    let revealedFrame = false;
    let readyTimer: number | undefined;
    let fallbackTimer: number | undefined;
    let staticTimer: number | undefined;
    let heightFallbackTimer: number | undefined;
    const heightGuard = new McpAppHeightGuard();
    heightGuard.resize(element.clientWidth);
    const loadingTimer = window.setTimeout(() => setLoading(true), 400);
    const clearTimers = () => {
      window.clearTimeout(loadingTimer);
      window.clearTimeout(readyTimer);
      window.clearTimeout(fallbackTimer);
      window.clearTimeout(staticTimer);
      window.clearTimeout(heightFallbackTimer);
    };
    const rememberHeight = (height: number) => {
      heightByCard.delete(heightKey);
      heightByCard.set(heightKey, height);
      if (heightByCard.size > 100) {
        heightByCard.delete(heightByCard.keys().next().value!);
      }
      setHeight(height);
    };
    const reveal = () => {
      if (disposed || revealedFrame || !frame) return;
      revealedFrame = true;
      clearTimers();
      frame.style.opacity = '1';
      frame.style.pointerEvents = 'auto';
      if (!initialized && latestHeight !== undefined) setHeight(latestHeight);
      if (initialized && !sizeDelivered && latestHeight !== undefined) {
        // A size measured before the result can describe the empty form.
        heightFallbackTimer = window.setTimeout(() => {
          if (modeRef.current === 'inline' && latestHeight !== undefined) rememberHeight(latestHeight);
        }, 500);
      }
      setRevealed(true);
      setLoading(false);
    };
    const invoke: AppInvoker = (id, input) => window.electronAPI.maker.mcpApps(id, input);
    const post = (message: AppRpc) => frame?.contentWindow?.postMessage(message, '*');
    const fail = (error: unknown) => {
      if (!disposed) {
        clearTimers();
        setLoading(false);
        setRevealed(false);
        setError(mcpAppFailureKey(error));
        frame?.remove();
        setMode('inline');
      }
    };
    const controller = new McpAppController(
      invoke,
      sessionId,
      clientId,
      post,
      (message) => {
        if (disposed) return;
        if (message.method === 'ui/notifications/sandbox-handshake-started') handshakeStarted = true;
        if (message.method === 'ui/notifications/sandbox-result-delivered') resultDelivered = true;
        if (message.method === 'ui/notifications/initialized') initialized = true;
        if (message.method === 'ui/notifications/sandbox-escape') setMode('inline');
        if (message.method === 'ui/notifications/size-changed' && modeRef.current === 'inline') {
          const value = message.params?.height;
          if (typeof value === 'number' && Number.isFinite(value)) {
            latestHeight = heightGuard.accept(value);
            if (initialized && resultDelivered) {
              sizeDelivered = true;
              window.clearTimeout(heightFallbackTimer);
              rememberHeight(latestHeight);
              reveal();
            } else if (revealedFrame) {
              setHeight(latestHeight);
            }
          }
        }
        if (initialized && resultDelivered && !revealedFrame && readyTimer === undefined)
          readyTimer = window.setTimeout(reveal, 150);
        if (message.method === 'ui/notifications/host-context-changed') {
          const controls = message.params?.['cindy/host-controls'];
          if (controls && typeof controls === 'object')
            setCanFullscreen((controls as { fullscreenButton?: boolean }).fullscreenButton === true);
          const mode = message.params?.displayMode;
          if (mode === 'inline' || mode === 'fullscreen') setMode(mode);
        }
      },
      fail,
    );
    controllerRef.current = controller;
    setLoading(false);
    setRevealed(false);
    setCanFullscreen(false);
    setError(undefined);
    setHeight(heightByCard.get(heightKey) ?? 320);
    setMode('inline');
    const receive = (event: MessageEvent) => {
      if (!frame || event.source !== frame.contentWindow) return;
      const message = event.data as AppRpc;
      if (message?.method === 'ui/notifications/sandbox-proxy-ready') {
        controller.sandboxReady(`cindy-mcp-app://${localViewId}-view/resource`);
      } else controller.receive(message);
    };
    window.addEventListener('message', receive);
    const paintBackdrop = () => {
      if (frame) frame.style.backgroundColor = findMcpAppBackdropColor(element);
    };
    const syncSandboxScheme = () => {
      if (!frame || !localViewId) return;
      frame.contentWindow?.postMessage(
        { type: 'cindy:sandbox-color-scheme', scheme: readHostColorScheme() },
        `cindy-mcp-app://${localViewId}`,
      );
    };
    paintBackdropRef.current = paintBackdrop;
    const readContext = () => hostContext(localeRef.current, element, modeRef.current === 'fullscreen');
    let lastContext = JSON.stringify(readContext());
    const update = () => {
      if (disposed || !visibleRef.current || !localViewId || !element.clientWidth) return;
      const context = readContext();
      const key = JSON.stringify(context);
      if (key === lastContext) return;
      lastContext = key;
      if (modeRef.current === 'inline') heightGuard.resize(element.clientWidth);
      void controller.context(context).catch(() => {});
    };
    updateContextRef.current = update;
    void controller
      .open(readContext())
      .then((document) => {
        if (!document || disposed) return;
        localViewId = document.viewId;
        setBorder(document.prefersBorder);
        frame = window.document.createElement('iframe');
        frame.title = appTitle;
        frame.addEventListener('load', () => {
          if (!disposed && !revealedFrame) {
            staticTimer = window.setTimeout(() => { if (!handshakeStarted) reveal(); }, 150);
          }
        }, { once: true });
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
        frame.setAttribute(
          'allow',
          "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'",
        );
        frame.style.cssText = 'width:100%;height:100%;display:block;border:0;opacity:0;pointer-events:none';
        frame.src = `cindy-mcp-app://${localViewId}/sandbox?scheme=${readHostColorScheme()}`;
        frame.style.backgroundColor = findMcpAppBackdropColor(element);
        frame.addEventListener('load', syncSandboxScheme);
        element.appendChild(frame);
        fallbackTimer = window.setTimeout(reveal, 1_500);
        update();
      })
      .catch((error) => {
        fail(error);
        void controller.close().catch(() => {});
      });
    const stopThemeObserver = observeHostTheme(() => {
      paintBackdrop();
      syncSandboxScheme();
      update();
    });
    const sizeObserver = new ResizeObserver(update);
    sizeObserver.observe(element);
    return () => {
      disposed = true;
      clearTimers();
      controllerRef.current = undefined;
      updateContextRef.current = undefined;
      paintBackdropRef.current = undefined;
      // Notify before hiding the frame; close() retains the View until the
      // teardown response arrives or the bounded wait expires.
      controller.prepareNativeClose();
      stopThemeObserver();
      frame?.removeEventListener('load', syncSandboxScheme);
      sizeObserver.disconnect();
      // Atomic move preserves the Chromium frame during its bounded teardown handshake.
      if (frame) {
        const { top, left, width, height } = frame.getBoundingClientRect();
        Object.assign(frame.style, {
          position: 'fixed',
          top: `${top}px`, left: `${left}px`,
          width: `${width}px`, height: `${height}px`,
          opacity: '0', pointerEvents: 'none',
        });
        frame.inert = true;
        const body = document.body as HTMLElement & {
          moveBefore?: (node: Node, child: Node | null) => void;
        };
        if (frame.isConnected && body.isConnected) {
          try {
            body.moveBefore?.(frame, null);
          } catch {
            // A rejected atomic move must still close the controller and detach its listener.
          }
        }
      }
      void controller
        .close()
        .catch(() => {})
        .finally(() => {
          frame?.remove();
          window.removeEventListener('message', receive);
        });
    };
  }, [sessionId, clientId, attempt, appTitle, mounted, heightKey]);

  const switchMode = (next: 'inline' | 'fullscreen') => {
    if (next === 'inline') setMode('inline');
    void controllerRef.current?.displayMode(next).catch(() => {});
  };
  useLayoutEffect(() => {
    if (mode !== 'fullscreen') return;
    const dialog = card.current;
    if (!dialog) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    // The same native dialog stays mounted inline and fullscreen. Its modal
    // top layer supplies inert background and cross-frame Tab containment
    // without moving or remounting the live, cross-origin App document.
    dialog.close();
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('button[data-exit-fullscreen]')?.focus();
    return () => {
      dialog.close();
      dialog.setAttribute('open', '');
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [mode]);
  useLayoutEffect(() => { updateContextRef.current?.(); }, [locale, mode]);
  useLayoutEffect(() => { paintBackdropRef.current?.(); }, [mode]);
  const isFullscreen = mode === 'fullscreen';
  const fullscreenLabel = t(isFullscreen ? 'mcpApps.exitFullscreen' : 'mcpApps.openFullscreen');
  return (
    <dialog
      ref={card}
      open
      className={
        isFullscreen
          ? 'mcp-app-fullscreen fixed inset-4 z-50 m-0 flex h-auto max-h-none w-auto max-w-none flex-col rounded-xl border border-border bg-[var(--surface-elevated)] p-0 text-inherit'
          : `static mx-0 my-3 w-full max-w-none overflow-hidden rounded-xl bg-transparent p-0 text-inherit ${border ? 'border border-border' : 'border-0'}`
      }
      role={isFullscreen ? 'dialog' : 'region'}
      aria-modal={isFullscreen ? true : undefined}
      aria-label={appTitle}
      onCancel={(event) => {
        event.preventDefault();
        switchMode('inline');
      }}
    >
      <div className="flex h-7 shrink-0 items-center gap-2 px-2 text-12 text-[var(--text-secondary)]">
        <span className="min-w-0 truncate">{appTitle}</span>
        {customMcpName && <span className="shrink-0">{t('mcpApps.customMcp')}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {loading && visible && !revealed && <Spinner size={14} />}
          {error && (
            <Button variant="secondary" size="sm" onClick={() => setAttempt((value) => value + 1)}>
              {t('mcpApps.retry')}
            </Button>
          )}
          {!error && (isFullscreen || (revealed && canFullscreen)) && (
            <Button
              variant="secondary"
              tone="quiet"
              size="sm"
              className={isFullscreen ? undefined : 'h-7 w-7 p-0'}
              data-exit-fullscreen={isFullscreen ? true : undefined}
              style={isFullscreen ? WINDOW_NO_DRAG_STYLE : undefined}
              aria-label={fullscreenLabel}
              title={fullscreenLabel}
              onClick={() => switchMode(isFullscreen ? 'inline' : 'fullscreen')}
            >
              {isFullscreen ? fullscreenLabel : <Maximize2 size={14} aria-hidden />}
            </Button>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className="px-3 pb-3 text-13 text-[var(--text-secondary)]">
          {t(error)}
        </p>
      )}
      {error && fallbackText && (
        <p className="whitespace-pre-wrap break-words px-3 pb-3 text-14 text-[var(--text-primary)]">
          {fallbackText}
        </p>
      )}
      <div
        ref={root}
        aria-busy={visible && !revealed && !error ? true : undefined}
        style={{
          height: error ? 0 : isFullscreen ? undefined : height,
          flex: isFullscreen ? 1 : undefined,
          minHeight: 0,
        }}
      />
    </dialog>
  );
}
