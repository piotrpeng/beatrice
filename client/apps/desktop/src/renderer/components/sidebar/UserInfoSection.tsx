// Modified by the Kwork project.
import { useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Flame, Settings, Shield, Smartphone } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Avatar } from '@/components/avatar/Avatar';
import { Tip } from '@/components/ui/tooltip';
import { useSettingsPath } from '@/features/team/nav';
import { useAuth } from '@/contexts/AuthContext';
import { useUpdateStatus } from '@/hooks/useUpdateStatus';
import { useUpdateBannerDismiss } from '@/hooks/useUpdateBannerDismiss';
import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';
import { shouldLabelRegion } from '../../../shared/regionCode';
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import { MobileDownloadDialog } from './MobileDownloadDialog';

interface UserInfoSectionProps {
  isCollapsed: boolean;
  onOpenUpdateNotice?: () => void;
}

export function UserInfoSection({ isCollapsed, onOpenUpdateNotice }: UserInfoSectionProps) {
  const { user, mode, isCanary } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [mobileDownloadOpen, setMobileDownloadOpen] = useState(false);
  const mobileDownloadButtonRef = useRef<HTMLButtonElement>(null);
  const { t } = useTranslation();
  // 在团队空间里打开这个空间的设置（设置页下面接上团队空间那一块），其他地方打开应用设置
  const settingsPath = useSettingsPath();

  // 火焰按钮双职责:
  // - 正常情况(无 pending update 或 banner 未 dismiss)→ 弹更新历史 Dialog。
  // - 有 pending update 且 banner 已被 dismiss → 涂黑 + 点击唤回 banner
  //   (更新历史入口暂时让位,banner 再次出现后关掉才会回到"历史入口"模式)。
  const { status } = useUpdateStatus();
  const { dismissed, restore } = useUpdateBannerDismiss();
  const hasPendingUpdate = status === 'ready' || status === 'superseding' || status === 'shared_install';
  const isFlameReopen = hasPendingUpdate && dismissed;

  const isLocal = mode === 'local';
  const displayName = user?.name ?? (isLocal ? t('settings.userProfile.local.name') : '');

  if (!user && !isLocal) return null;

  // 未登录(跳过登录)态没有身份可展示:头像兜底用中性人形图标,而不是拿状态文案
  // 取首字——那会渲染成「未」/「N」这类无意义字符,且四语各不相同。
  const showNotSignedInGlyph = !user && isLocal;
  const avatar = <Avatar kind="member" name={showNotSignedInGlyph ? '' : displayName} avatar={user?.avatar} size={isCollapsed ? 'lg' : 'md'} round />;
  const appDisplayVersion = window.electronAPI.appDisplayVersion;
  const appDisplayVersionDetail = window.electronAPI.appDisplayVersionDetail;
  // 版本行的区域前缀。「哪些区域要标」只有 CINDY_REGION_CODE 一个事实源(issue
  // 反馈链路同源),口径见 DESIGN.md §16.3 与 region-and-editions.md §2.3:
  // cn → CN、dev → Dev、**global 不标**——Cindy 默认版本不给自己贴标签自证是全球版,
  // global 构建这一行只剩版本号。展示文案走 i18n(同 login.regionPill.* 的做法),
  // 便于日后改判为「中国大陆版」这类可译文案时不必回改组件;key 写成字面量分支而非
  // 动态拼接,保证 bun run check:i18n 的静态提取能看到全部 key。一致性由
  // __tests__/regionCode.consistency.test.ts 逐区域逐语言断言。
  const appRegionLabel = !shouldLabelRegion(CURRENT_CINDY_REGION)
    ? null
    : CURRENT_CINDY_REGION === 'cn'
      ? t('sidebar.user.regionCodeCn')
      : t('sidebar.user.regionCodeDev');
  const appVersionLabel = appRegionLabel
    ? `${appRegionLabel} · ${appDisplayVersion}`
    : appDisplayVersion;
  const appVersionLabelDetail = appRegionLabel
    ? `${appRegionLabel} · ${appDisplayVersionDetail}`
    : appDisplayVersionDetail;
  const remoteAvailable = mode === 'cloud';

  const handleClick = () => {
    if (`${location.pathname}${location.search}` !== settingsPath) {
      navigate(settingsPath);
    }
  };

  const openRemoteSettings = () => {
    setMobileDownloadOpen(false);
    navigate('/settings?tab=remote-control');
  };

  const openLinkedDevices = () => {
    setMobileDownloadOpen(false);
    navigate('/settings?tab=remote-control&section=devices');
  };

  // AWB 产品模式没有移动端配套：下载手机版入口与设备弹窗整组隐藏
  //（移动端已从本 fork 移除，AWB 下 remoteAvailable 也恒为 false）。
  const mobileDownloadEntry = isAwbProductModeEnabled()
    ? null
    : (
        <button
          ref={mobileDownloadButtonRef}
          type="button"
          onClick={() => setMobileDownloadOpen(true)}
          aria-label={t('sidebar.user.downloadMobile')}
          className={cn(
            'mobile-download-btn',
            'flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full',
            !isCollapsed && 'mr-1',
            'border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)]',
            'text-[var(--sidebar-user-card-text)] transition-colors hover:bg-sidebar-item-hover',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          )}
        >
          <Smartphone className="h-3 w-3" aria-hidden="true" />
        </button>
      );

  if (isCollapsed) {
    return (
      <>
        <div className="mt-auto flex h-[66px] flex-col items-center justify-center gap-1 px-3">
          <button
            onClick={handleClick}
            role="link"
            aria-label={t('sidebar.user.settingsLink', { name: displayName })}
            className="flex min-w-0 items-center justify-center text-left"
          >
            <div
              className="relative size-8 shrink-0"
              title={isCanary ? t('sidebar.user.canaryBadge') : undefined}
            >
              {avatar}
              {isCanary && (
                <span
                  aria-label={t('sidebar.user.canaryBadge')}
                  className={cn(
                    'absolute -bottom-0.5 -right-0.5',
                    'flex h-3 w-3 items-center justify-center rounded-full',
                    'bg-foreground text-background ring-2 ring-sidebar',
                  )}
                >
                  <Shield size={8} strokeWidth={2.5} />
                </span>
              )}
            </div>
          </button>
          {mobileDownloadEntry}
        </div>
        {!isAwbProductModeEnabled() && (
          <MobileDownloadDialog
            open={mobileDownloadOpen}
            onOpenChange={setMobileDownloadOpen}
            remoteAvailable={remoteAvailable}
            onOpenRemoteSettings={openRemoteSettings}
            onOpenDevices={openLinkedDevices}
            triggerRef={mobileDownloadButtonRef}
          />
        )}
      </>
    );
  }

  return (
    <div className="mt-auto px-3 pb-3 pt-2">
      {/* 胶囊整体承载 hover(方案 D):玻璃底色加深一档;悬停右侧操作按钮时用
        :has() 把胶囊底色还原,只让当前按钮高亮,避免双层叠色。 */}
      <div
        className={cn(
          'flex h-10 items-center rounded-full border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)] px-[7px]',
          'transition-colors hover:bg-[var(--sidebar-user-card-bg-hover)]',
          'has-[.flame-btn:hover]:bg-[var(--sidebar-user-card-bg)]',
          'has-[.settings-btn:hover]:bg-[var(--sidebar-user-card-bg)]',
          'has-[.mobile-download-btn:hover]:bg-[var(--sidebar-user-card-bg)]',
        )}
      >
        <button
          onClick={handleClick}
          role="link"
          aria-label={t('sidebar.user.settingsLink', { name: displayName })}
          className={cn('flex min-w-0 flex-1 items-center gap-[10px]', 'text-left')}
        >
          {/* 头像 — 灰度用户右下角加盾牌角标 */}
          <div
            className="relative size-6 shrink-0"
            title={isCanary ? t('sidebar.user.canaryBadge') : undefined}
          >
            {avatar}
            {isCanary && (
              // ring-2 ring-sidebar 用 sidebar 背景色作为分隔环，避免角标和头像糊在一起
              <span
                aria-label={t('sidebar.user.canaryBadge')}
                className={cn(
                  'absolute -bottom-0.5 -right-0.5',
                  'flex h-3 w-3 items-center justify-center rounded-full',
                  'bg-[var(--sidebar-user-card-text)] text-background ring-2 ring-sidebar',
                )}
              >
                <Shield size={8} strokeWidth={2.5} />
              </span>
            )}
          </div>

          {/* Name & plan — fade in/out with collapse。
            折叠 rail（64px）下必须整个移出布局（hidden）——flex-1 占位会把
            头像挤出 64px 可视区（旧 w-0 折叠时代 opacity 即可，rail 时代不行）。 */}
          <div
            className={cn(
              'flex min-w-0 flex-1 flex-col justify-center',
              'transition-opacity duration-200 ease-in-out',
              'opacity-100',
            )}
          >
            <p className="truncate text-14 font-semibold leading-[1.286] text-[var(--sidebar-user-card-text)]">
              {displayName}
            </p>
            {/* 2px gap 与同栏 userNameContainer 保持一致。 */}
            <p
              className="truncate text-10 leading-[1.3] text-[var(--sidebar-user-card-text)]"
              title={appVersionLabelDetail}
            >
              {appVersionLabel}
            </p>
          </div>
        </button>

        {mobileDownloadEntry}

        {/* 设置入口：整张卡点了也进设置，齿轮让人一眼认出来 */}
        <Tip text={t('sidebar.user.openSettings')} side="top">
          <button
            type="button"
            onClick={handleClick}
            aria-label={t('sidebar.user.openSettings')}
            className={cn(
              'settings-btn',
              'mr-1 flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full',
              'border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)]',
              'text-[var(--sidebar-user-card-text)] transition-colors hover:bg-sidebar-item-hover',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <Settings className="h-3 w-3" aria-hidden="true" />
          </button>
        </Tip>

        {/* Flame icon button — 默认打开更新历史;banner 被 dismiss 且有 pending
          update 时切换为「唤回 banner」入口,视觉涂黑(fill 实心 + foreground 主色)
          告诉用户还有更新等待确认。rail 走上面的头像-only 分支,不会渲染这颗;
          busy 让路时折叠火焰才是最小化提醒,展开态才用这颗涂黑入口。 */}
        {(onOpenUpdateNotice || isFlameReopen) && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              if (isFlameReopen) {
                restore();
              } else {
                onOpenUpdateNotice?.();
              }
            }}
            aria-label={
              isFlameReopen
                ? status === 'shared_install'
                  ? t('update.banner.sharedInstall.reopen')
                  : t('sidebar.user.reopenUpdateBanner')
                : t('sidebar.user.viewReleaseNotes')
            }
            className={cn(
              'flame-btn',
              'flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full',
              'border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)]',
              'transition-colors hover:bg-sidebar-item-hover',
              'transition-opacity duration-200 ease-in-out',
              'opacity-100',
            )}
          >
            <Flame
              className={cn(
                'h-3 w-3',
                isFlameReopen
                  ? 'fill-current text-[var(--sidebar-user-card-text)]'
                  : 'text-[var(--sidebar-user-card-text)]',
              )}
            />
          </button>
        )}
      </div>

      {!isAwbProductModeEnabled() && (
        <MobileDownloadDialog
          open={mobileDownloadOpen}
          onOpenChange={setMobileDownloadOpen}
          remoteAvailable={remoteAvailable}
          onOpenRemoteSettings={openRemoteSettings}
          onOpenDevices={openLinkedDevices}
          triggerRef={mobileDownloadButtonRef}
        />
      )}
    </div>
  );
}
