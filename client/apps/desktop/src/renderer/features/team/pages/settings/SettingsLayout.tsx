/**
 * 设置各分区共用的页面骨架（照 Multica settings-layout）：
 * - SettingsTab：分区页体，顶部是描述（分区大标题和范围徽标由 SettingsPage 统一画），其余内容之间统一间距；
 *   actions 放到页头大标题右边（照 Multica SettingsTab actions）；
 * - SettingsSection：小节 = 标题 + 描述 + 可选的右侧操作（新建 / 筛选这类，不放保存按钮）+ 内容；
 * - SettingsScopeBadge：这页的设置存在哪（账号 / 这台电脑 / 当前团队空间）；
 * - useSaveStatus + SettingsSaveState：自动保存的行内状态（保存中 / 已保存 / 失败）。
 */
import { AlertCircle, Building2, Check, Laptop, Loader2, UserRound } from 'lucide-react';
import { createContext, useCallback, useContext, useId, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { SETTINGS_SECTION_TITLE_CLASS } from '@/components/settings/settingsRowClasses';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { useTeamSpaceId } from '../../nav';
import { useSpace } from '../../spaces/useSpace';

export type SettingsScope = 'account' | 'device' | 'space';

const SCOPE_ICON = { account: UserRound, device: Laptop, space: Building2 };

export function SettingsScopeBadge({ scope }: { scope: SettingsScope }) {
  const { t } = useTranslation('team');
  const { space } = useSpace(useTeamSpaceId());
  const Icon = SCOPE_ICON[scope];
  return (
    <span data-slot="settings-scope"
      className="inline-flex h-5 min-w-0 max-w-full items-center gap-1 rounded-full bg-[var(--surface-chip)] px-2 text-12 font-medium text-[var(--text-secondary)]">
      <Icon size={12} strokeWidth={1.8} aria-hidden className="shrink-0" />
      <span className="truncate">{t(`settings.scope.${scope}`, { name: space?.name ?? '' })}</span>
    </span>
  );
}

/** 页头右侧操作的挂载点，TeamSettingsPanel 提供 */
export const SettingsActionsSlot = createContext<HTMLElement | null>(null);

export function SettingsTab({ description, actions, children }: { description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  const slot = useContext(SettingsActionsSlot);
  return (
    <div className={cn('flex flex-col gap-6', description ? 'mt-1' : 'mt-5')}>
      {actions && slot && createPortal(actions, slot)}
      {description ? <p className="max-w-2xl text-13 leading-6 text-[var(--text-secondary)]">{description}</p> : null}
      {children}
    </div>
  );
}

export function SettingsSection({
  title,
  description,
  action,
  anchor,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  /** 右侧操作（新建、筛选等）；保存按钮放在内容下面，不放这里 */
  action?: ReactNode;
  anchor?: string;
  children?: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} data-settings-anchor={anchor} className={cn('flex flex-col gap-3', className)}>
      <div className="flex min-w-0 items-end justify-between gap-4">
        <div className="min-w-0">
          <h3 id={headingId} className={SETTINGS_SECTION_TITLE_CLASS}>{title}</h3>
          {description ? <p className="mt-1 text-12 leading-5 text-[var(--text-secondary)]">{description}</p> : null}
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/** 包一次保存：开始 → saving，成功 → saved，抛错 → error（错误原样继续抛，由调用方提示） */
export function useSaveStatus() {
  const [status, setStatus] = useState<SaveStatus>('idle');
  const run = useCallback(async <T,>(save: () => Promise<T>): Promise<T> => {
    setStatus('saving');
    try {
      const result = await save();
      setStatus('saved');
      return result;
    } catch (error) {
      setStatus('error');
      throw error;
    }
  }, []);
  return { status, run, reset: useCallback(() => setStatus('idle'), []) };
}

export function SettingsSaveState({ status }: { status: SaveStatus }) {
  const { t } = useTranslation('team');
  if (status === 'idle') return null;
  const Icon = status === 'saving' ? Loader2 : status === 'saved' ? Check : AlertCircle;
  return (
    <span role="status"
      className={cn('inline-flex items-center gap-1.5 text-12', status === 'error' ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>
      <Spinner icon={Icon} size={12} spinning={status === 'saving'} aria-hidden />
      {t(`settings.saveState.${status}`)}
    </span>
  );
}
