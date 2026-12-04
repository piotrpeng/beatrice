/**
 * 设置·偏好设置（照 Multica preferences-tab）：
 * - 「打开任务」：点任务卡片 / 行时打开详情页还是悬浮预览，Shift+点击打开另一种。存在这台电脑上，所有团队空间共用（issues/peek）。
 * - 「创建任务时显示的字段」：新建任务对话框工具栏上常驻哪些字段，手动创建和数字员工创建各一列；存在这台电脑上、每个团队空间各一份（issues/createFields）。
 * - 「评论与对话」：评论栏吸底、回复正在运行的员工时的默认方式，以及浮动对话开关。
 * Multica 这页的主题、语言等在 Kwork 的「应用设置」里，这里只放 Team 自己的。
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS, SETTINGS_ROW_CLASS } from '@/components/settings/settingsRowClasses';
import { SelectField } from '@/components/ui/select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

import { ActorField, actorOption } from '../../components/ActorField';
import { setFloatingChatEmployee, setFloatingChatEnabled, useFloatingChatEmployee, useFloatingChatState } from '../../chat/floatingChatStore';
import { usableEmployees } from '../../chat/useChatData';
import { setComposerPrefs, useComposerPrefs, type RunningReply } from '../../comments/composerPrefs';
import { teamQueryClient } from '../../query/client';
import { employeeListOptions } from '../../query/queries';

import {
  MANUAL_CREATE_FIELDS,
  QUICK_CREATE_FIELDS,
  setCreateFieldVisible,
  useCreateFields,
} from '../../issues/createFields';
import { setIssueOpenMode, useIssueOpenMode, type IssueOpenMode } from '../../issues/peek';
import { useTeamSpaceId } from '../../nav';
import { SettingsSection, SettingsTab } from './SettingsLayout';
import { QuotaRetrySection } from '@/components/settings/QuotaRetrySection';

const fieldLabelKey = (f: string) => `field.${f === 'due_date' ? 'dueDate' : f === 'start_date' ? 'startDate' : f}`;

/** 新建任务对话框的字段 × 创建方式：勾上的常驻工具栏，没勾的收进「⋯」（有值时照样显示）。数字员工创建只支持三个字段，其余打「—」。 */
function CreateFieldsMatrix() {
  const { t } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const fields = useCreateFields(spaceId);
  const manual = t('createFields.manual');
  const quick = t('createFields.quick');
  return (
    <SettingsSection title={t('createFields.title')}>
      <div className={SETTINGS_CARD_CLASS}>
        <table className="w-full text-13">
          <thead>
            <tr className="border-b border-[var(--settings-theme-card-border)] text-12 text-[var(--text-tertiary)]">
              <th scope="col" className="px-4 py-2 text-left font-medium">{t('createFields.field')}</th>
              <th scope="col" className="w-32 px-4 py-2 text-center font-medium">{quick}</th>
              <th scope="col" className="w-32 px-4 py-2 text-center font-medium">{manual}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--settings-theme-card-border)]">
            {MANUAL_CREATE_FIELDS.map((field) => {
              const label = t(fieldLabelKey(field));
              const quickOk = (QUICK_CREATE_FIELDS as string[]).includes(field);
              return (
                <tr key={field}>
                  <th scope="row" className="px-4 py-2.5 text-left font-normal">{label}</th>
                  <td className="px-4 py-2.5 text-center">
                    {quickOk ? (
                      <input
                        type="checkbox"
                        aria-label={`${label} · ${quick}`}
                        checked={(fields.quick as string[]).includes(field)}
                        onChange={(e) => setCreateFieldVisible(spaceId, 'quick', field, e.target.checked)}
                      />
                    ) : (
                      <span className="text-[var(--text-tertiary)]" title={t('createFields.unsupported')} aria-label={t('createFields.unsupported')}>
                        —
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-center">
                    <input
                      type="checkbox"
                      aria-label={`${label} · ${manual}`}
                      checked={fields.manual.includes(field)}
                      onChange={(e) => setCreateFieldVisible(spaceId, 'manual', field, e.target.checked)}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </SettingsSection>
  );
}

function CommentsAndChatSection() {
  const { t } = useTranslation('teamChat');
  const commentT = useTranslation('teamIssues').t;
  const prefs = useComposerPrefs();
  const { enabled } = useFloatingChatState();
  const runningReplyOptions: { value: RunningReply; label: string }[] = [
    { value: 'steer', label: commentT('prefs.runningReply.steer') },
    { value: 'after_run', label: commentT('prefs.runningReply.after_run') },
  ];
  const spaceId = useTeamSpaceId();
  const configured = useFloatingChatEmployee(spaceId);
  const employees = useQuery(employeeListOptions(spaceId), teamQueryClient).data ?? [];
  const available = usableEmployees(employees);
  const selected = available.find((employee) => employee.id === configured)?.id ?? '';
  return (
    <SettingsSection title={commentT('prefs.title')}>
      <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
        <div className={SETTINGS_ROW_CLASS} data-settings-anchor="sticky-comment-bar">
          <div className="min-w-0 flex-1 text-13 font-medium">{commentT('prefs.sticky')}</div>
          <Switch checked={prefs.sticky} aria-label={commentT('prefs.sticky')}
            onCheckedChange={(sticky) => setComposerPrefs({ sticky })} />
        </div>
        <div className={SETTINGS_ROW_CLASS} data-settings-anchor="running-employee-reply">
          <div className="min-w-0 flex-1 text-13 font-medium">{commentT('prefs.runningReply.title')}</div>
          <SelectField
            value={prefs.runningReply}
            options={runningReplyOptions}
            ariaLabel={commentT('prefs.runningReply.title')}
            onValueChange={(runningReply) => setComposerPrefs({ runningReply })}
            className="w-44 max-w-full"
          />
        </div>
        <div className={SETTINGS_ROW_CLASS} data-settings-anchor="comment-image-layout">
          <div className="min-w-0 flex-1 text-13 font-medium">{commentT('prefs.imageLayout.title')}</div>
          <SelectField
            value={prefs.imageLayout}
            options={[
              { value: 'thumbnails', label: commentT('prefs.imageLayout.thumbnails') },
              { value: 'full', label: commentT('prefs.imageLayout.full') },
            ]}
            ariaLabel={commentT('prefs.imageLayout.title')}
            onValueChange={(imageLayout) => setComposerPrefs({ imageLayout })}
            className="w-44 max-w-full"
          />
        </div>
        <div className={SETTINGS_ROW_CLASS} data-settings-anchor="floating-chat">
          <div className="min-w-0 flex-1 text-13 font-medium">{t('floating.setting')}</div>
          <Switch checked={enabled} aria-label={t('floating.setting')} onCheckedChange={setFloatingChatEnabled} />
        </div>
        <div className={SETTINGS_ROW_CLASS} data-settings-anchor="quick-chat-employee">
          <div className="min-w-0 flex-1 text-13 font-medium">{t('floating.quickEmployee')}</div>
          <div className="w-44 min-w-0">
            <ActorField
              ariaLabel={t('floating.quickEmployee')}
              value={selected}
              options={[
                { value: '', label: t('floating.autoEmployee') },
                ...available.map((employee) => actorOption('employee', employee.id, employee.name, employee.id)),
              ]}
              disabled={!enabled || !available.length}
              onChange={(id) => setFloatingChatEmployee(spaceId, id || null)}
            />
          </div>
        </div>
      </div>
    </SettingsSection>
  );
}

export function PreferencesSettings() {
  const { t } = useTranslation('teamIssues');
  const mode = useIssueOpenMode();
  return (
    <SettingsTab>
      <CommentsAndChatSection />
      <SettingsSection title={t('peek.openMode')}>
        <div className={SETTINGS_CARD_CLASS}>
          <div className={SETTINGS_ROW_CLASS}>
            <SegmentedControl<IssueOpenMode>
              aria-label={t('peek.openMode')}
              value={mode}
              onValueChange={setIssueOpenMode}
              options={[
                { value: 'page', label: t('peek.page') },
                { value: 'peek', label: t('peek.peek') },
              ]}
            />
          </div>
        </div>
      </SettingsSection>
      <CreateFieldsMatrix />
      <SettingsSection title={t('settings.run.title', { ns: 'team' })}>
        <QuotaRetrySection mode="team" />
      </SettingsSection>
    </SettingsTab>
  );
}
