/**
 * SoloTeamToolRow — Settings → 工具 → 内置工具列表里的「团队空间」行（`kwork_team`）。
 *
 * 开(默认)：Solo 会话里的 AI 能以你本人身份操作团队空间，权限和你自己操作一样；关：新开 / 接回的
 * 会话不再带团队工具，已有令牌立即作废。跟其他内置工具不同，事实源是 Server 上的用户设置
 * （`GET/PATCH /team/v1/me` 的 `solo_team_tools`），跟账号走，没有按项目覆盖。
 */

import { useTranslation } from 'react-i18next';
import { Users } from 'lucide-react';

import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { saveTeamMe, useTeamMe } from '@/features/team/useTeamMe';

export function SoloTeamToolRow({ divider }: { divider: boolean }) {
  const { t } = useTranslation();
  const me = useTeamMe();
  if (!me) return null;
  const name = t('settings.soloTeamTools.name');

  return (
    <div
      id="settings-search-target-builtin-tools-solo-team"
      className={cn(
        'flex items-center justify-between gap-3 px-4 py-[14px]',
        divider && 'border-t border-[var(--settings-theme-card-border)]',
      )}
    >
      <div className="flex items-center gap-3 min-w-0">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--settings-input-bg)]">
          <Users size={16} className="text-[var(--settings-section-title)]" />
        </div>
        <div className="flex flex-col gap-[8px] min-w-0">
          <p className="text-14 font-medium leading-[1.25] text-[var(--settings-section-title)] truncate">
            {name}
          </p>
          <p className="text-12 leading-[1.35] text-[var(--settings-section-desc)]">
            {t('settings.soloTeamTools.hint')}
          </p>
        </div>
      </div>

      <Switch
        className="shrink-0"
        checked={me.solo_team_tools !== false}
        onCheckedChange={(next) => {
          saveTeamMe({ solo_team_tools: next }).catch(() =>
            toast.error(t('settings.soloTeamTools.saveFailed')),
          );
        }}
        aria-label={t('settings.builtinTools.toggleAria', { name })}
      />
    </div>
  );
}
