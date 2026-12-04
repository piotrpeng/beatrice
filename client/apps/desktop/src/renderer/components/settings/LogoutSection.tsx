// Modified by the Kwork project.
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { useLogout } from '@/hooks/useLogout';
import { AccountDeletionSection } from './AccountDeletionSection';

export function LogoutSection() {
  const { mode, user } = useAuth();
  const { handleLogout } = useLogout();
  const { t } = useTranslation();

  // AWB 管理端 operator 身份：退出入口在资料卡右侧，本段不重复。
  if (user?.id?.startsWith('awb:')) return null;
  // 本地模式无账号不显示；云账号与原版一致。
  if (mode !== 'cloud') return null;

  return (
    <div className="flex flex-col gap-2.5">
      <button
        type="button"
        onClick={() => void handleLogout()}
        aria-label={t('settings.logout.aria')}
        className={cn(
          'flex h-[42px] w-full items-center justify-center rounded-full',
          'bg-[var(--settings-logout-bg)]',
          'border border-[var(--settings-logout-border)]',
          'text-13 font-medium text-[var(--settings-logout-text)]',
          'hover:bg-[var(--settings-logout-hover-bg)]',
          'transition-colors',
        )}
      >
        {t('settings.logout.button')}
      </button>
      <AccountDeletionSection />
    </div>
  );
}
