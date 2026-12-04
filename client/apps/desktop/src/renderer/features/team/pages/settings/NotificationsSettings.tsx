/**
 * 设置·通知（照 Multica notifications-tab），按团队空间和用户保存。
 * 状态变更默认静音；角落角色与对话回复开关仅影响桌面提醒。
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { SelectField } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { LoadFailed } from '../../components/LoadStates';
import { teamQueryClient } from '../../query/client';
import { notificationPrefsOptions, type NotificationPrefs } from '../../query/pageQueries';
import { teamPath, useTeamSpaceId } from '../../nav';
import { SettingsSection, SettingsTab } from './SettingsLayout';

export const NOTIFICATION_GROUPS = [
  'assignments',
  'status_changes',
  'comments',
  'mentions',
  'updates',
  'agent_activity',
  'reactions',
  'new_issues',
] as const;

type PrefKey = (typeof NOTIFICATION_GROUPS)[number] | 'squad_handoffs' | 'system_notifications' | 'chat_replies' | 'auto_archive_completed' | 'auto_archive_agent_trigger';
const isEnabled = (prefs: NotificationPrefs, key: PrefKey) =>
  (prefs[key] ?? (key === 'status_changes' || key === 'auto_archive_agent_trigger' ? 'muted' : 'all')) === 'all';

export function NotificationsSettings() {
  const { t } = useTranslation('teamInbox');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const path = `/team/v1/spaces/${encodeURIComponent(spaceId)}/notification-preferences`;
  const options = notificationPrefsOptions(spaceId);
  const query = useQuery(options, teamQueryClient);
  // 没取到就是没有：不能当作「全开」再拿空对象去覆盖服务端已有的设置，开关禁用、给重试
  const prefs = query.data ?? null;
  const loadFailed = query.isError && !query.data;
  const setPrefs = (next: NotificationPrefs) => teamQueryClient.setQueryData(options.queryKey, next);
  const load = () => void teamQueryClient.invalidateQueries({ queryKey: options.queryKey });

  const save = async (key: string, value: NotificationPrefs[string]) => {
    // 在缓存里最新的设置上改这一项（PUT 是整份覆盖，连点几项时不能拿渲染时的旧值）
    const current = teamQueryClient.getQueryData<NotificationPrefs>(options.queryKey);
    if (!current) return;
    const next = { ...current };
    if (value === undefined) delete next[key];
    else next[key] = value;
    setPrefs(next);
    try {
      await teamApi.put(path, { preferences: next });
      if (key === 'others_issues') {
        void teamQueryClient.invalidateQueries({ predicate: (q) =>
          q.queryKey[0] === 'issue-detail' && q.queryKey.at(-1) === 'subscribers' });
      }
    } catch {
      toast.error(t('settings.failed'));
      load();
    }
  };
  const toggle = (key: PrefKey, enabled: boolean) =>
    save(key, enabled ? (key === 'status_changes' || key === 'auto_archive_agent_trigger' ? 'all' : undefined) : 'muted');

  const renderGroup = (key: (typeof NOTIFICATION_GROUPS)[number] | 'squad_handoffs', nested = false) => (
    <div className={cn("flex items-center gap-4 px-4 py-3", nested && "pl-8")}>
      <div className="min-w-0 flex-1">
        <div className="text-13 font-medium">{t(`settings.groups.${key}.label`)}</div>
        <div className="mt-0.5 text-12 text-muted-foreground">{t(`settings.groups.${key}.description`)}</div>
      </div>
      <Switch
        checked={isEnabled(prefs ?? {}, key)}
        disabled={!prefs}
        aria-label={t(`settings.groups.${key}.label`)}
        onCheckedChange={(checked) => void toggle(key, checked)}
      />
    </div>
  );

  return (
    <SettingsTab>
      <SettingsSection title={t('settings.title')}>
        {loadFailed && <LoadFailed className="p-4" message={query.error?.message} onRetry={load} />}
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-13 font-medium">{t('settings.others_issues.label')}</div>
              <div className="text-12 text-muted-foreground">{t('settings.others_issues.description')}</div>
            </div>
            <SelectField
              size="sm"
              className="max-w-[45%]"
              ariaLabel={t('settings.others_issues.label')}
              disabled={!prefs}
              value={prefs?.others_issues === 'all' ? 'all' : 'key_updates'}
              options={[
                { value: 'key_updates', label: t('settings.others_issues.key_updates') },
                { value: 'all', label: t('settings.others_issues.all') },
              ]}
              onValueChange={(value) => void save('others_issues', value === 'all' ? 'all' : undefined)}
            />
          </div>
          {NOTIFICATION_GROUPS.map((key) => (
            <div key={key}>
              {renderGroup(key)}
              {key === 'comments' && prefs && isEnabled(prefs, key) && renderGroup('squad_handoffs', true)}
            </div>
          ))}
        </div>
      </SettingsSection>
      <SettingsSection title={t('settings.leaving.title')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-13 font-medium">{t('settings.leaving.auto_archive')}</div>
              <div className="text-12 text-muted-foreground">{t('settings.leaving.description')}</div>
            </div>
            <Switch checked={isEnabled(prefs ?? {}, 'auto_archive_completed')} disabled={!prefs}
              aria-label={t('settings.leaving.auto_archive')}
              onCheckedChange={(checked) => void toggle('auto_archive_completed', checked)} />
          </div>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-13 font-medium">{t('settings.leaving.auto_archive_agent_trigger')}</div>
              <div className="text-12 text-muted-foreground">{t('settings.leaving.agent_trigger_description')}</div>
            </div>
            <Switch checked={isEnabled(prefs ?? {}, 'auto_archive_agent_trigger')} disabled={!prefs}
              aria-label={t('settings.leaving.auto_archive_agent_trigger')}
              onCheckedChange={(checked) => void toggle('auto_archive_agent_trigger', checked)} />
          </div>
          <button type="button" className="w-full px-4 py-3 text-left text-13 hover:bg-[var(--surface-hover)]"
            onClick={() => navigate(teamPath(spaceId, 'inbox?view=archived'))}>
            {t('list.archived_title')}
          </button>
        </div>
      </SettingsSection>
      <SettingsSection title={t('settings.system.title')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1 text-13 font-medium">{t('settings.system.label')}</div>
            <Switch
              checked={prefs ? prefs.system_notifications !== 'muted' : true}
              disabled={!prefs}
              aria-label={t('settings.system.label')}
              onCheckedChange={(checked) => void toggle('system_notifications', checked)}
            />
          </div>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-13 font-medium">{t('settings.groups.chat_replies.label')}</div>
              <div className="mt-0.5 text-12 text-muted-foreground">{t('settings.groups.chat_replies.description')}</div>
            </div>
            <Switch
              checked={isEnabled(prefs ?? {}, 'chat_replies')}
              disabled={!prefs}
              aria-label={t('settings.groups.chat_replies.label')}
              onCheckedChange={(checked) => void toggle('chat_replies', checked)}
            />
          </div>
        </div>
      </SettingsSection>
    </SettingsTab>
  );
}
