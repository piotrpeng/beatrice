// Modified by the Kwork project.
import { ExternalLink, Menu } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { Tip } from '@/components/ui/tooltip';
import { useFeedbackUpdates } from '@/features/issue-tracker/FeedbackUpdatesProvider';
import { useSettingsPath } from '@/features/team/nav';
import { cn } from '@/lib/utils';
import { checkForUpdateWithToast } from '@/lib/checkForUpdateWithToast';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';

const log = createLogger('MenuButton');
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export function MenuButton() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  // 在团队空间里打开这个空间的设置，和左下角账号卡同一个去处
  const settingsPath = useSettingsPath();
  const [menuOpen, setMenuOpen] = useState(false);
  const { events } = useFeedbackUpdates();
  const unread = new Set(events.map((event) => event.number)).size;
  const unreadLabel = unread ? t('issueTracker.updates.unread', { count: unread }) : '';

  const openHelpManual = async () => {
    try {
      const { controlPlaneUrl } = await window.electronAPI.awb.get();
      if (controlPlaneUrl) {
        const { success } = await window.electronAPI.openExternal(`${controlPlaneUrl.replace(/\/+$/, '')}/help/`);
        if (success) return;
      }
    } catch (error) {
      log.warn('Could not open the help manual', error);
    }
    toast.error(t('titleBar.helpManualOpenFailed'));
  };

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Tip text={t('titleBar.menu')} side="bottom" controlledOpen={menuOpen ? false : undefined}>
          {/* 尺寸与 ChromeActions 的折叠按钮同规格(h-7 / 图标 15 / rounded-md),
              与折叠态标题行图标(「…」h-7 / 15)视觉重量一致。 */}
          <button
            className={cn(
              'relative flex items-center justify-center',
              'h-7 w-7 rounded-md',
              'text-titlebar-icon',
              'transition-colors',
              'hover:bg-titlebar-button-hover',
              'focus-visible:outline-none',
            )}
            aria-label={[t('titleBar.menu'), unreadLabel].filter(Boolean).join(' · ')}
          >
            <Menu size={15} />
            {unread > 0 && <span aria-hidden className="absolute right-[3px] top-1 size-1.5 rounded-full bg-blue-500" />}
          </button>
        </Tip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {/* 设置入口:Windows / Linux 没有原生应用菜单(installApplicationMenu 非
            darwin 直接置 null),macOS「设置…」菜单项在这些平台不可见;侧栏底部
            用户卡片虽可进设置但无可见「设置」标识,可发现性不足(#1881)。此处
            常驻应用内左上角菜单,与 MainLayout 'open-settings' 命令同一判定
            (pathname + search,见 MainLayout currentPathRef):已在设置默认页时
            不重复导航;在 /settings?tab=xxx 子页时回到设置默认页,与 macOS 原生
            菜单「设置…」行为一致。 */}
        <DropdownMenuItem
          onSelect={() => {
            log.info('Settings clicked');
            if (`${location.pathname}${location.search}` !== settingsPath) {
              navigate(settingsPath);
            }
          }}
        >
          {t('titleBar.menuItems.settings')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            log.info('Help clicked');
            navigate('/settings?tab=help');
          }}
        >
          {t('titleBar.menuItems.help')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void openHelpManual()}>
          {t('titleBar.menuItems.helpManual')}
          <ExternalLink size={13} className="ml-auto" aria-hidden="true" />
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            log.info('Issues clicked');
            navigate('/issues');
          }}
        >
          {t('titleBar.menuItems.issues')}
          {unread > 0 && (
            <span aria-label={unreadLabel} className="ml-auto rounded-full bg-blue-500/15 px-1.5 text-11 tabular-nums text-blue-500 dark:text-blue-400">
              {unread}
            </span>
          )}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => { void checkForUpdateWithToast(t); }}
        >
          {t('titleBar.menuItems.checkForUpdates')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
