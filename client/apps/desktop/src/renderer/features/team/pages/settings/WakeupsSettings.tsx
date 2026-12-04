/**
 * 设置·唤醒（照 Multica settings/components/wakeups-tab）：系统规则「子任务结束时」的空间默认开关与默认指令。
 * 存在团队空间 settings 里：`system_wakeup_child_done`（只有显式 false 才关）、`system_wakeup_child_done_instruction`。
 * 内置指令原文、进行中的任务里单独改过这条规则的个数从 `/spaces/{id}/system-wakeups/child_done` 取；
 * 单独改过的任务不跟随这里的默认值。owner/admin 可改，其他人只读并看到原因。
 * 开关立即生效；默认指令手动保存，取消 / 保存在输入框下面，最多 4000 字节。内置指令默认收成一行。
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_HINT_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { useTeamSpaceId } from '../../nav';
import { refreshTeamQueries, teamQueryClient } from '../../query/client';
import { spaceChildDoneOptions, wakeupKeys } from '../../query/pageQueries';
import { useSpace } from '../../spaces/useSpace';
import { CHILD_DONE_ENABLED_SETTING, CHILD_DONE_INSTRUCTION_SETTING } from '../../wakeups/model';
import { SettingsSection, SettingsTab } from './SettingsLayout';

export function WakeupsSettings() {
  const { t } = useTranslation('teamWakeups');
  const spaceId = useTeamSpaceId();
  const { space, refresh } = useSpace(spaceId);
  const defaults = useQuery(spaceChildDoneOptions(spaceId), teamQueryClient).data ?? null;
  const settings = space?.settings ?? {};
  const saved = settings[CHILD_DONE_INSTRUCTION_SETTING];
  const savedInstruction = typeof saved === 'string' ? saved : '';
  const [draft, setDraft] = useState(savedInstruction);
  const [error, setError] = useState(false);
  const [showBuiltin, setShowBuiltin] = useState(false);
  useEffect(() => setDraft(savedInstruction), [savedInstruction]);
  const canEdit = space?.role === 'owner' || space?.role === 'admin';

  const patch = async (values: Record<string, unknown>) => {
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}`, { settings: values });
      refresh();
      void refreshTeamQueries({ queryKey: wakeupKeys.all(spaceId) });
    } catch {
      toast.error(t('settings.save_error'));
    }
  };

  const save = () => {
    const next = draft.trim();
    if (defaults && new TextEncoder().encode(next).length > defaults.instruction_max_bytes) {
      setError(true);
      return;
    }
    void patch({ [CHILD_DONE_INSTRUCTION_SETTING]: next || null });
  };

  const dirty = draft.trim() !== savedInstruction.trim();

  return (
    <SettingsTab>
      <SettingsSection title={t('settings.child_done')} description={t('settings.child_done_description')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-13 font-medium">{t('settings.enabled')}</div>
              {defaults && defaults.customized > 0 && (
                <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-0.5')}>{t('settings.customized', { count: defaults.customized })}</p>
              )}
            </div>
            <Switch
              checked={settings[CHILD_DONE_ENABLED_SETTING] !== false}
              disabled={!space || !canEdit}
              aria-label={t('settings.enabled')}
              // null 删掉这个键 = 回到默认开启
              onCheckedChange={(checked) => void patch({ [CHILD_DONE_ENABLED_SETTING]: checked ? null : false })}
            />
          </div>
          {/* 默认指令要手动保存：取消 / 保存在输入框下面，不放标题行 */}
          <div className="flex flex-col gap-2 px-4 py-3">
            <label htmlFor="team-wakeup-instruction" className="text-13 font-medium">{t('settings.instruction')}</label>
            <Textarea
              id="team-wakeup-instruction"
              rows={3}
              value={draft}
              disabled={!space || !canEdit}
              placeholder={t('settings.instruction_placeholder')}
              aria-invalid={error || undefined}
              onChange={(value) => {
                setDraft(value);
                setError(false);
              }}
            />
            {error && (
              <p role="alert" className="text-12 text-[var(--text-danger)]">
                {t('settings.instruction_invalid', { max: defaults?.instruction_max_bytes })}
              </p>
            )}
            {defaults && (
              <div
                data-testid="wakeup-builtin-instruction"
                className="flex items-start gap-2 rounded-lg bg-[var(--surface-chip)] px-3 py-2 text-12 leading-5 text-[var(--text-secondary)]"
              >
                <p className={cn('min-w-0 flex-1', showBuiltin ? 'whitespace-pre-wrap break-words' : 'truncate')}>
                  <span className="font-medium">{t('settings.builtin')}</span>
                  {defaults.builtin_instruction}
                </p>
                <button
                  type="button"
                  className="shrink-0 text-[var(--text-primary)] hover:underline"
                  aria-expanded={showBuiltin}
                  onClick={() => setShowBuiltin((v) => !v)}
                >
                  {showBuiltin ? t('settings.builtin_collapse') : t('settings.builtin_expand')}
                </button>
              </div>
            )}
            {canEdit && (
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="secondary" disabled={!dirty} onClick={() => {
                  setDraft(savedInstruction);
                  setError(false);
                }}>
                  {t('settings.cancel')}
                </Button>
                <Button size="sm" variant="cta" disabled={!dirty} onClick={save}>
                  {t('settings.save')}
                </Button>
              </div>
            )}
          </div>
        </div>
        {space && !canEdit && <p className="text-12 text-[var(--text-secondary)]">{t('settings.admin_only')}</p>}
      </SettingsSection>
    </SettingsTab>
  );
}
