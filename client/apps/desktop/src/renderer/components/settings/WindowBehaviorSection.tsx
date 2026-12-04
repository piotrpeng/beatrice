/**
 * WindowBehaviorSection — 「应用行为」section:本机相关的应用级开关。
 *
 * 四项设置:
 *  0. 「登录电脑后自动启动」(loginItem):在 Windows 与 macOS 显示,读写系统登录启动项,默认不注册;
 *     本机应用级设置,产品模式照留。
 *  1. 「保持电脑唤醒」(keepAwake):main 用 powerSaveBlocker 防系统休眠、放行锁屏。
 *     **AWB 产品模式不渲染这一行**:keepAwake 的读写通道住在 device-link,而产品模式
 *     编译 flavor 不装载 device-link runtime 与 IPC(preload 给的是会抛错的 disabled
 *     桩),留着这行点下去必定弹回。见 docs/guides/AWB-隐藏清单.md。
 *  2. 「关闭主窗口时」(windowsCloseBehavior):仅 Windows 显示,选择退出或收起到托盘。
 *  3. 「后台窗口首次左键点击仅激活不透传」(swallowActivationClick,PR #446):仅
 *     macOS + Windows 有实际效果,Linux 上两条底层路径均 no-op,故该行在 Linux 隐藏。
 *     这是桌面窗口行为、与 AWB 工作区无关,产品模式照留。
 *
 * 卡片样式沿用 NotificationSection 的规格(rounded 12 / Card bg / 1px Board /
 * padding 20)以保持视觉一致。
 */
// Modified by the Kwork project.

import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';

import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { useSwallowActivationClickSettings } from '@/hooks/useSwallowActivationClickSettings';
import { useKeepAwakeSetting } from '@/hooks/useKeepAwakeSetting';
import { useLoginItemSetting } from '@/hooks/useLoginItemSetting';
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { WindowsCloseBehavior } from '../../../shared/windowBehavior';

/**
 * 本 section 在产品模式 / 当前平台上还有没有可渲染的行。
 * 产品模式收掉 keepAwake 后 Linux 上三项全无,调用方据此连 section 容器一起摘掉,
 * 不留一块空 padding。
 */
export function showsWindowBehaviorSection(): boolean {
  if (!isAwbProductModeEnabled()) return true;
  const platform = window.electronAPI?.platform;
  return platform === 'darwin' || platform === 'win32';
}

/** 一张开关卡片:左侧标签 + 说明(+ 可选补充说明行),右侧开关。 */
function BehaviorCard({
  id,
  label,
  hint,
  note,
  checked,
  onCheckedChange,
  ariaLabel,
  disabled,
}: {
  id?: string;
  label: string;
  hint: string;
  note?: ReactNode;
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <div
      id={id}
      className={cn(
        'flex items-center justify-between gap-3 rounded-xl p-5',
        'bg-[var(--settings-theme-card-bg)]',
        'border border-[var(--settings-theme-card-border)]',
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p
          className="text-13 font-medium text-[var(--settings-section-sublabel)]"
          style={{ letterSpacing: '0.12px' }}
        >
          {label}
        </p>
        <p className="whitespace-pre-line text-12 leading-[1.4] text-[var(--text-secondary)]">
          {hint}
        </p>
        {note}
      </div>

      <Switch
        checked={checked}
        onCheckedChange={onCheckedChange}
        aria-label={ariaLabel}
        disabled={disabled}
      />
    </div>
  );
}

export function WindowBehaviorSection() {
  const { enabled, setEnabled } = useSwallowActivationClickSettings();
  // 产品模式下 keepAwake 通道不存在,传 false 让 hook 不去读一台没有该 IPC 的 main。
  const awbProduct = isAwbProductModeEnabled();
  const { keepAwake, setKeepAwake } = useKeepAwakeSetting(!awbProduct);
  const loginItem = useLoginItemSetting();
  const { t } = useTranslation();
  // macOS 上 acceptFirstMouse 是 Cocoa 级参数、只在 BrowserWindow 构造时读一次,
  // 用户切完开关下次启动才生效——单独渲染一行"需要重启应用"避免和主 hint 混在
  // 同一段落里被忽略。Windows 上是 renderer JS 即时生效,不加提示。
  const isMac = window.electronAPI?.platform === 'darwin';
  // swallowActivationClick 仅 mac/win 有效,Linux 上隐藏该行。
  const showsSwallowActivationClick = isMac || window.electronAPI?.platform === 'win32';
  const isWindows = window.electronAPI?.platform === 'win32';
  const [windowsCloseBehavior, setWindowsCloseBehaviorState] =
    useState<WindowsCloseBehavior | null>(null);

  useEffect(() => {
    if (!isWindows) return;
    let active = true;
    void window.electronAPI.windowBehavior
      .getWindowsCloseBehavior()
      .then((behavior) => {
        if (active) setWindowsCloseBehaviorState(behavior);
      })
      .catch(() => {
        // Keep the unselected first-close state if main is unavailable.
      });
    return () => {
      active = false;
    };
  }, [isWindows]);

  const setWindowsCloseBehavior = (behavior: WindowsCloseBehavior): void => {
    const previous = windowsCloseBehavior;
    setWindowsCloseBehaviorState(behavior);
    void window.electronAPI.windowBehavior.setWindowsCloseBehavior(behavior).catch(() => {
      setWindowsCloseBehaviorState(previous);
    });
  };

  return (
    <div className="flex flex-col gap-[14px]">
      <h2 className="text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]">
        {t('settings.windowBehavior.title')}
      </h2>

      {!awbProduct && (
        <BehaviorCard
          id="settings-search-settings-devices-keepAwake"
          label={t('settings.devices.keepAwake')}
          hint={t('settings.devices.keepAwakeHint')}
          checked={keepAwake}
          onCheckedChange={(v) => void setKeepAwake(v)}
          ariaLabel={t('settings.devices.keepAwake')}
        />
      )}

      {loginItem.supported && (
        <BehaviorCard
          id="settings-search-login-item"
          label={t('settings.windowBehavior.loginItem.label')}
          hint={t('settings.windowBehavior.loginItem.hint')}
          checked={Boolean(loginItem.state?.enabled || loginItem.state?.requiresApproval)}
          disabled={!loginItem.state?.available || loginItem.busy}
          onCheckedChange={(enabled) => void loginItem.setEnabled(enabled)}
          ariaLabel={t('settings.windowBehavior.loginItem.label')}
          note={
            <div
              className="text-12 leading-[1.4] text-[var(--settings-section-sublabel)]"
              aria-live="polite"
            >
              {loginItem.error ? (
                <p role="alert">{t(`settings.windowBehavior.loginItem.${loginItem.error}`)}</p>
              ) : loginItem.state?.requiresApproval ? (
                <p>{t('settings.windowBehavior.loginItem.requiresApproval')}</p>
              ) : loginItem.busy ? (
                <p>{t('settings.windowBehavior.loginItem.loading')}</p>
              ) : null}
            </div>
          }
        />
      )}

      {isWindows && (
        <div
          className={cn(
            'cindy-segmented-row rounded-xl p-5',
            'bg-[var(--settings-theme-card-bg)]',
            'border border-[var(--settings-theme-card-border)]',
          )}
        >
          <div className="flex min-w-0 flex-col gap-1">
            <p id="settings-search-settings-windowBehavior-closeBehavior-label"
              className="text-13 font-medium text-[var(--settings-section-sublabel)]"
              style={{ letterSpacing: '0.12px' }}
            >
              {t('settings.windowBehavior.closeBehavior.label')}
            </p>
            <p className="text-12 leading-[1.4] text-[var(--text-secondary)]">
              {t('settings.windowBehavior.closeBehavior.hint')}
            </p>
          </div>

          <SegmentedControl
            aria-label={t('settings.windowBehavior.closeBehavior.aria')}
            value={windowsCloseBehavior}
            onValueChange={setWindowsCloseBehavior}
            options={(['tray', 'quit'] as const).map((behavior) => ({
              value: behavior,
              label: t(`settings.windowBehavior.closeBehavior.${behavior}`),
            }))}
          />
        </div>
      )}

      {showsSwallowActivationClick && (
        <BehaviorCard
          id="settings-search-activation-click"
          label={t('settings.windowBehavior.swallowActivationClickLabel')}
          hint={t('settings.windowBehavior.swallowActivationClickHint')}
          note={
            isMac ? (
              <p className="text-12 leading-[1.4] text-[var(--text-secondary)]">
                {t('settings.windowBehavior.macRestartNote')}
              </p>
            ) : undefined
          }
          checked={enabled}
          onCheckedChange={setEnabled}
          ariaLabel={t('settings.windowBehavior.swallowActivationClickAria')}
        />
      )}
    </div>
  );
}
