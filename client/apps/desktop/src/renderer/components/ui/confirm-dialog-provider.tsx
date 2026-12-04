// Modified by the Kwork project.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { BlockingConfirmContext } from '@/components/ui/blocking-confirm';

export interface ConfirmOptions {
  presentation?: 'standard';
  /** Authentication expiry must be actionable above other confirmation dialogs. */
  blocking?: boolean;
  /** 要求逐字输入 expected 才能确认；见 ConfirmDialogProps.requireTypedConfirmation。 */
  requireTypedConfirmation?: {
    expected: string;
    label: ReactNode;
    placeholder?: string;
  };
  /** 允许正文和富内容被框选复制；见 ConfirmDialogProps.contentSelectable。 */
  contentSelectable?: boolean;
  title: string;
  description?: string;
  /** 可选的标题与正文样式；仅调用方显式传入时生效。 */
  textClassName?: string;
  /** 富内容区(渲染在 description 之后;见 ConfirmDialogProps.content)。 */
  content?: ReactNode;
  /** 弹窗最大宽度(px),缺省 400;见 ConfirmDialogProps.maxWidth。 */
  maxWidth?: number;
  confirmText?: string;
  cancelText?: string;
  /** 主按钮变体;destructive 走语义 destructive token(见 ConfirmDialogProps)。 */
  confirmVariant?: 'default' | 'destructive';
  /** 第三按钮的色调;danger = 红字(如「放弃修改」)。见 ConfirmDialogProps.tertiaryTone。 */
  tertiaryTone?: 'danger';
  /** 主按钮文字前的小图标(见 ConfirmDialogProps.confirmIcon)。 */
  confirmIcon?: ReactNode;
  /** 让屏幕阅读器开场朗读覆盖 content 清单(见 ConfirmDialogProps.describeContent)。 */
  describeContent?: boolean;
  showCancel?: boolean;
  /**
   * 设了就在弹窗底部加一个"下次不再提示"复选框,并把勾选状态以 '1' 写入
   * `localStorage[dontShowAgainKey]`。下次同 key 调 confirm() 时直接 resolve(true)
   * 跳过弹窗。仅作用于 confirm() (boolean 契约) ; confirmThree() 不受影响。
   * 如需重置,删除对应 localStorage 键即可。
   */
  dontShowAgainKey?: string;
  /** 复选框文案,默认"下次不再提示"。 */
  dontShowAgainLabel?: string;
  /**
   * 让默认焦点落到主按钮(而非 Radix 默认的 Cancel)。
   * 仅适合"主操作非破坏性"的弹窗,例如"前往设置 / 取消"。
   * 破坏性确认(删除/重置等)请保持默认。
   */
  autoFocusConfirm?: boolean;
}

const DONT_SHOW_AGAIN_PREFIX = 'confirm-dialog.skip:';

function isSkipped(key: string): boolean {
  try {
    return localStorage.getItem(DONT_SHOW_AGAIN_PREFIX + key) === '1';
  } catch {
    return false;
  }
}

function markSkipped(key: string): void {
  try {
    localStorage.setItem(DONT_SHOW_AGAIN_PREFIX + key, '1');
  } catch {
    // localStorage 写失败(隐私模式 / 配额)不致命,下次再问一遍即可。
  }
}

/** 三状态结果:'confirm' = 主按钮 / 'tertiary' = 第三按钮 / 'cancel' = 次按钮、Esc、外部点击。 */
export type ConfirmThreeResult = 'confirm' | 'tertiary' | 'cancel';

export interface ConfirmThreeOptions extends Omit<ConfirmOptions, 'blocking'> {
  /** 第三按钮文案。必填 —— 缺它走不到三状态分支。 */
  tertiaryText: string;
}

/** 带业务复选框的 confirm(如装意识的"立即开启"):返回确认与勾选态。 */
export interface ConfirmWithCheckboxOptions extends Omit<ConfirmOptions, 'blocking' | 'dontShowAgainKey' | 'dontShowAgainLabel'> {
  /** 复选框文案。复用 ConfirmDialog 的复选框管线,但不写 localStorage(纯本次语义)。 */
  checkboxLabel: string;
  /** 复选框初始勾选态,缺省 false;每次弹出都复位到该值。 */
  checkboxDefaultChecked?: boolean;
}

interface ConfirmDialogContextValue {
  confirm: (options: ConfirmOptions, signal?: AbortSignal) => Promise<boolean>;
  /** 三状态 confirm — 用于「保存 / 不保存 / 取消」这类需要区分 cancel 与 negative 的场景。 */
  confirmThree: (options: ConfirmThreeOptions) => Promise<ConfirmThreeResult>;
  /** 带业务复选框(初始勾选态由 checkboxDefaultChecked 决定,缺省不勾;取消时 checked 恒为 false)。 */
  confirmWithCheckbox: (options: ConfirmWithCheckboxOptions) => Promise<{ ok: boolean; checked: boolean }>;
}

interface QueueItem {
  options: ConfirmOptions & {
    tertiaryText?: string;
    checkboxLabel?: string;
    checkboxDefaultChecked?: boolean;
  };
  resolve: (value: ConfirmThreeResult, dontShowAgain?: boolean) => void;
}

const ConfirmDialogContext = createContext<ConfirmDialogContextValue | null>(null);

/**
 * 一次性清掉之前可能被误勾选的 markdown 保存确认 skip 键。Ctrl+S 之前不弹窗、
 * 直接写盘,有用户在弹窗版本里勾了"下次不再提示"以为只关弹窗,结果连按钮路径
 * 也跳了 —— 这里强制重置一次,让用户重新选择。sentinel 键保证只跑一次。
 * 后续不需要再清的话,这一段连同 sentinel 一起删掉即可。
 */
function clearStaleSkipsOnce(): void {
  const SENTINEL = 'confirm-dialog.cleanup.v1';
  try {
    if (localStorage.getItem(SENTINEL) === '1') return;
    localStorage.removeItem(DONT_SHOW_AGAIN_PREFIX + 'doc.markdown.save-confirm');
    localStorage.setItem(SENTINEL, '1');
  } catch {
    // localStorage 不可用 → 跳过,下次启动再试一次也无害。
  }
}

// The app's ordinary modal family uses 10000, nested popovers use 10010,
// and toast notifications use 10100.
const BLOCKING_CONFIRM_Z_INDEX = 10090;

function useConfirmDialogSlot(isPaused?: () => boolean) {
  const queue = useRef<QueueItem[]>([]);
  const active = useRef<QueueItem | null>(null);
  const answered = useRef(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [currentItem, setCurrentItem] = useState<QueueItem | null>(null);
  const [open, setOpen] = useState(false);

  const showNext = useCallback(() => {
    if (active.current || isPaused?.()) return;
    const next = queue.current.shift();
    if (!next) return;
    active.current = next;
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    answered.current = false;
    setCurrentItem(next);
    setOpen(true);
  }, [isPaused]);

  const enqueue = useCallback((item: QueueItem) => {
    queue.current.push(item);
    showNext();
  }, [showNext]);

  const settle = useCallback((result: ConfirmThreeResult, checked?: boolean) => {
    if (!active.current || answered.current) return;
    answered.current = true;
    active.current.resolve(result, checked);
    setOpen(false);
  }, []);

  const abort = useCallback((item: QueueItem) => {
    const queuedIndex = queue.current.indexOf(item);
    if (queuedIndex >= 0) {
      queue.current.splice(queuedIndex, 1);
      item.resolve('cancel');
      return;
    }
    if (active.current === item) settle('cancel');
  }, [settle]);

  useEffect(() => {
    if (open || !currentItem) return;
    const timer = setTimeout(() => {
      active.current = null;
      setCurrentItem(null);
      showNext();
    }, 200);
    return () => clearTimeout(timer);
  }, [currentItem, open, showNext]);

  return {
    currentItem,
    open,
    enqueue,
    abort,
    showNext,
    isActive: useCallback(() => active.current !== null, []),
    previousFocus: () => previousFocus.current,
    handleConfirm: (options?: { dontShowAgain?: boolean }) => settle('confirm', options?.dontShowAgain),
    handleTertiary: () => settle('tertiary'),
    handleOpenChange: (next: boolean) => {
      if (!next) settle('cancel');
    },
  };
}

function renderConfirmSlot(slot: ReturnType<typeof useConfirmDialogSlot>) {
  const { currentItem } = slot;
  if (!currentItem) return null;
  return (
    <ConfirmDialog
      zIndex={currentItem.options.blocking ? BLOCKING_CONFIRM_Z_INDEX : undefined}
      restoreFocusTarget={currentItem.options.blocking ? slot.previousFocus : undefined}
      presentation={currentItem.options.presentation}
      requireTypedConfirmation={currentItem.options.requireTypedConfirmation}
      contentSelectable={currentItem.options.contentSelectable}
      open={slot.open}
      onOpenChange={slot.handleOpenChange}
      title={currentItem.options.title}
      description={currentItem.options.description}
      textClassName={currentItem.options.textClassName}
      content={currentItem.options.content}
      maxWidth={currentItem.options.maxWidth}
      confirmText={currentItem.options.confirmText}
      cancelText={currentItem.options.cancelText}
      // confirmVariant 此前没有透传:GhostConfirmDialogHost 的 danger 分支
      // 一直被静默丢掉(spread 绕过了多余属性检查),这里补上。
      confirmVariant={currentItem.options.confirmVariant}
      confirmIcon={currentItem.options.confirmIcon}
      describeContent={currentItem.options.describeContent}
      showCancel={currentItem.options.showCancel}
      tertiaryText={currentItem.options.tertiaryText}
      tertiaryTone={currentItem.options.tertiaryTone}
      autoFocusConfirm={currentItem.options.autoFocusConfirm ?? currentItem.options.blocking}
      dontShowAgainLabel={
        currentItem.options.dontShowAgainKey
          ? currentItem.options.dontShowAgainLabel ?? '下次不再提示'
          : currentItem.options.checkboxLabel
      }
      checkboxDefaultChecked={currentItem.options.checkboxDefaultChecked}
      onConfirm={slot.handleConfirm}
      onTertiary={slot.handleTertiary}
    />
  );
}

export function ConfirmDialogProvider({ children }: { children: ReactNode }) {
  const cleanupOnceRef = useRef(false);
  if (!cleanupOnceRef.current) {
    cleanupOnceRef.current = true;
    clearStaleSkipsOnce();
  }

  const blocking = useConfirmDialogSlot();
  const regular = useConfirmDialogSlot(blocking.isActive);
  const blockingActive = blocking.currentItem !== null;
  const showNextRegular = regular.showNext;
  useEffect(() => {
    if (!blockingActive) showNextRegular();
  }, [blockingActive, showNextRegular]);

  const { enqueue: enqueueRegular, abort: abortRegular } = regular;
  const { enqueue: enqueueBlocking, abort: abortBlocking } = blocking;
  const confirm = useCallback(
    (options: ConfirmOptions, signal?: AbortSignal): Promise<boolean> => {
      if (signal?.aborted) return Promise.resolve(false);
      if (options.dontShowAgainKey && isSkipped(options.dontShowAgainKey)) {
        return Promise.resolve(true);
      }
      const enqueue = options.blocking ? enqueueBlocking : enqueueRegular;
      const abort = options.blocking ? abortBlocking : abortRegular;
      return new Promise<boolean>((resolve) => {
        const item: QueueItem = {
          options,
          resolve: (result, dontShowAgain) => {
            signal?.removeEventListener('abort', onAbort);
            if (result === 'confirm' && dontShowAgain && options.dontShowAgainKey) {
              markSkipped(options.dontShowAgainKey);
            }
            resolve(result === 'confirm');
          },
        };
        const onAbort = () => abort(item);
        signal?.addEventListener('abort', onAbort, { once: true });
        enqueue(item);
      });
    },
    [abortBlocking, abortRegular, enqueueBlocking, enqueueRegular],
  );

  const confirmThree = useCallback(
    (options: ConfirmThreeOptions): Promise<ConfirmThreeResult> =>
      new Promise((resolve) => enqueueRegular({ options, resolve })),
    [enqueueRegular],
  );

  const confirmWithCheckbox = useCallback(
    (options: ConfirmWithCheckboxOptions): Promise<{ ok: boolean; checked: boolean }> =>
      new Promise((resolve) => enqueueRegular({
        options,
        resolve: (result, checked) => resolve({ ok: result === 'confirm', checked: Boolean(checked) }),
      })),
    [enqueueRegular],
  );

  return (
    <ConfirmDialogContext.Provider value={{ confirm, confirmThree, confirmWithCheckbox }}>
      <BlockingConfirmContext.Provider value={blockingActive}>
        {children}
      </BlockingConfirmContext.Provider>
      {renderConfirmSlot(regular)}
      {renderConfirmSlot(blocking)}
    </ConfirmDialogContext.Provider>
  );
}

export function useConfirmDialog(): ConfirmDialogContextValue {
  const context = useContext(ConfirmDialogContext);
  if (!context) {
    throw new Error('useConfirmDialog must be used within ConfirmDialogProvider');
  }
  return context;
}

/** Same context as `useConfirmDialog`, but `null` outside a provider instead of throwing. */
export function useOptionalConfirmDialog(): ConfirmDialogContextValue | null {
  return useContext(ConfirmDialogContext);
}
