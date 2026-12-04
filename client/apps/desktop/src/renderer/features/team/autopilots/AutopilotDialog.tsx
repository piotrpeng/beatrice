/**
 * 新建 / 编辑自动化（照 Multica autopilot-dialog 的两栏）：顶部 ⚡「新建自动化 › 空间」+ 新建时
 * 「空白 / 模板」分段 + ×（「模板」页是两栏大卡片）；左栏大号名称 + 占满高度的 Runbook（和新建任务同一个 Markdown 编辑器）；
 * 右栏独立滚动、底部多留一截：执行者、关联项目（下拉和触发框同宽）、输出模式、任务标题模板、订阅者（创建任务模式），
 * 新建时再选触发方式（带图标的「时间表 / Webhook」）和时间表。
 * 右栏分组标题 13px 加粗、组内字段名 12px 灰字，控件满宽、14px 正文。
 * 底栏固定：取消 / 创建。改过表单后点「取消」、×、Esc、点遮罩都先问
 * （新建「放弃这条自动化？」、编辑「放弃未保存的修改？」，次按钮「继续编辑」）。
 * 编辑时传 focus='project'（详情页「去关联项目」）打开后直接展开「关联项目」下拉。
 * 从模板进入时，空间里只有一个能用的数字员工就直接选上。
 * 编辑时右栏也有时间表（照 Multica）：恰好一条时间表就地改、保存时一起写；没有就写「还没有时间表」加「添加时间表」；
 * 两条以上请去详情页「触发器」逐条改。Webhook 触发器的增删改在详情页。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import {
  BarChart3,
  Bug,
  ChevronRight,
  Clock,
  FileSearch,
  FolderKanban,
  GitPullRequest,
  Newspaper,
  Plus,
  Shield,
  Webhook,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { resolveIssueRef } from '../issues/detail/CommentComposer';
import { useMentionPicker } from '../issues/detail/useMentionPicker';
import { DIALOG_ICON_BUTTON } from '../issues/DialogHeader';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { OptionsPicker } from '../issues/pickers';
import { teamQueryClient } from '../query/client';
import { projectListOptions, squadListOptions } from '../query/queries';
import type { SpaceMember } from '../spaces/useSpace';
import type { TeamEmployeeLite } from '../squads/squadData';
import {
  autopilotErrorText,
  autopilotPath,
  autopilotsPath,
  describeSchedule,
  localTimezone,
  rememberTokens,
  TEMPLATES,
  type Autopilot,
  type AutopilotTrigger,
  type ExecutionMode,
  type TemplateId,
} from './autopilotData';
import { FieldButton, GroupLabel, ScheduleEditor, type ScheduleValue } from './ScheduleEditor';

const CommentEditor = lazy(() => import('../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

/**
 * Runbook 编辑器：@ 弹层和任务编号自动链接和评论、任务描述一样（照 Multica autopilot-dialog 的 ContentEditor）。
 * 输入框那层滚动区自己不是定位容器，弹层按外层 `relative` 容器定位、出现在输入框上方，不会被滚动区裁掉。
 */
function RunbookEditor({ spaceId, initial, onChange }: { spaceId: string; initial: string; onChange: (md: string) => void }) {
  const { t } = useTranslation('teamAutopilots');
  const picker = useMentionPicker({ spaceId });
  return (
    <>
      <CommentEditor ref={picker.editor} lists initial={initial} label={t('dialog.runbookPlaceholder')} className="min-h-[180px]"
        onChange={onChange} onTrigger={picker.onTrigger} onKeyDown={(e) => picker.onKeyDown(e)}
        resolveIssueRef={(ref) => resolveIssueRef(spaceId, ref)} />
      {picker.popup}
    </>
  );
}

export const TEMPLATE_ICONS: Record<TemplateId, LucideIcon> = {
  daily_news: Newspaper,
  pr_review: GitPullRequest,
  bug_triage: Bug,
  weekly_progress: BarChart3,
  dependency_audit: Shield,
  documentation_check: FileSearch,
};

export type Template = (typeof TEMPLATES)[number];

/**
 * 模板卡片网格：列表空状态和新建弹窗「模板」页共用。弹窗里（large）两栏大卡片铺满弹窗：
 * 图标块、标题、简介，底下一行灰字写默认时间表（「每天 09:00」）。
 */
export function TemplateGrid({ onPick, className, large = false }: {
  onPick: (tpl: Template) => void;
  className?: string;
  large?: boolean;
}) {
  const { t } = useTranslation('teamAutopilots');
  return (
    <div className={cn('grid w-full grid-cols-1 gap-3 sm:grid-cols-2', !large && 'lg:grid-cols-3', className)}>
      {TEMPLATES.map((tpl) => {
        const Icon = TEMPLATE_ICONS[tpl.id];
        return (
          <button key={tpl.id} type="button" onClick={() => onPick(tpl)}
            className={cn('flex items-start gap-3 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] text-left transition-colors hover:bg-[var(--surface-hover)]',
              large ? 'min-h-[132px] p-4' : 'p-3')}>
            {large ? (
              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)]">
                <Icon size={16} className="text-[var(--text-primary)]" />
              </span>
            ) : <Icon size={18} className="mt-0.5 shrink-0 text-muted-foreground" />}
            <div className={cn('min-w-0', large && 'flex h-full flex-col')}>
              <div className={cn('font-medium', large ? 'text-14' : 'text-13')}>{t(`templates.${tpl.id}.title`)}</div>
              <div className={cn('mt-0.5 text-muted-foreground', large ? 'line-clamp-3 text-13' : 'line-clamp-2 text-12')}>
                {t(`templates.${tpl.id}.summary`)}
              </div>
              {large && (
                <div className="mt-auto flex items-center gap-1 pt-3 text-12 text-[var(--text-tertiary)]">
                  <Clock size={12} />{describeSchedule(t, tpl.cron)}
                </div>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}

export interface PickerData {
  employees: TeamEmployeeLite[];
  squads: { id: string; name: string }[];
  projects: { id: string; title: string }[];
  members: SpaceMember[];
  spaceName: string;
}

const NO_SQUADS: PickerData['squads'] = [];
const NO_PROJECTS: PickerData['projects'] = [];

/** 执行者、项目、成员目录：小队和项目读共用的列表缓存，别处改了这里自动跟着变。 */
export function usePickerData(spaceId: string, employees: TeamEmployeeLite[], members: SpaceMember[], spaceName = ''): PickerData {
  const squads = useQuery(squadListOptions(spaceId), teamQueryClient).data ?? NO_SQUADS;
  const projects = useQuery(projectListOptions(spaceId), teamQueryClient).data ?? NO_PROJECTS;
  return { employees, squads, projects, members: members.filter((m) => m.kind !== 'ai'), spaceName };
}

type TriggerKind = 'schedule' | 'webhook';

/** 下拉弹层和触发框一样宽 */
const TRIGGER_WIDTH = 'w-[var(--radix-popover-trigger-width)]';

interface Form {
  title: string;
  runbook: string;
  assignee: string;
  projectId: string;
  mode: ExecutionMode;
  titleTemplate: string;
  subscribers: string[];
  kind: TriggerKind;
  schedule: ScheduleValue;
}

const blank = (): Form => ({
  title: '', runbook: '', assignee: '', projectId: '', mode: 'create_issue', titleTemplate: '', subscribers: [],
  kind: 'schedule', schedule: { cron: '0 9 * * *', timezone: localTimezone() },
});

export function AutopilotDialog({
  open,
  onOpenChange,
  spaceId,
  data,
  editing,
  template,
  focus,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  data: PickerData;
  /** 给了就是编辑 */
  editing?: Autopilot | null;
  /** 从列表空状态的模板卡片打开 */
  template?: Template | null;
  /** 打开后直接展开这一项 */
  focus?: 'project';
  onSaved: (autopilot: Autopilot) => void;
}) {
  const { t } = useTranslation('teamAutopilots');
  const { confirm } = useConfirmDialog();
  const [form, setForm] = useState<Form>(blank);
  const [view, setView] = useState<'blank' | 'templates'>('blank');
  /** 换一份 Runbook（打开、选模板）时重建编辑器 */
  const [editorKey, setEditorKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const initial = useRef('');
  /** 编辑时本次已写成功的时间表内容：自动化那一步失败后重试不再重复写（新增时会多建一条） */
  const scheduleWritten = useRef('');
  /** 编辑时「还没有时间表」点了「添加时间表」：保存时新建一条 */
  const [scheduleAdded, setScheduleAdded] = useState(false);
  const projectRef = useRef<HTMLButtonElement>(null);
  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));

  // 编辑时时间表面板代表的是它的时间表触发器（不是 triggers[0]：Webhook 自动化的第一条不是时间表）
  const schedules: AutopilotTrigger[] = editing?.triggers.filter((tr) => tr.kind === 'schedule') ?? [];
  const existingSchedule = schedules.length === 1 ? schedules[0] : null;
  const scheduleLocked = schedules.length >= 2;
  const editingSchedule = !editing || existingSchedule !== null || scheduleAdded;

  const invocable = data.employees.filter((e) => e.can_invoke !== false);
  const fromTemplate = (tpl: Template, base: Form): Form => ({
    ...base,
    title: t(`templates.${tpl.id}.title`),
    runbook: t(`templates.${tpl.id}.prompt`),
    schedule: { ...base.schedule, cron: tpl.cron },
    assignee: base.assignee || (invocable.length === 1 && data.squads.length === 0 ? `employee:${invocable[0].id}` : ''),
  });

  useEffect(() => {
    if (!open) return;
    setError('');
    setShowErrors(false);
    setView('blank');
    setScheduleAdded(false);
    scheduleWritten.current = '';
    let next: Form;
    if (editing) {
      next = {
        ...blank(),
        title: editing.title,
        runbook: editing.description,
        assignee: `${editing.assignee_type}:${editing.assignee_id}`,
        projectId: editing.project_id ?? '',
        mode: editing.execution_mode,
        titleTemplate: editing.issue_title_template ?? '',
        subscribers: editing.subscribers.map((s) => s.user_id),
      };
      const only = editing.triggers.filter((tr) => tr.kind === 'schedule');
      if (only.length === 1 && only[0].cron_expression) {
        next.schedule = { cron: only[0].cron_expression, timezone: only[0].timezone || localTimezone() };
      }
    } else {
      next = template ? fromTemplate(template, blank()) : blank();
    }
    setForm(next);
    initial.current = JSON.stringify(next);
    setEditorKey((k) => k + 1);
    // 只在打开、换编辑对象时取初值；数字员工列表晚到、编辑对象实时刷新都不重置已填的表单
  }, [open, editing?.id, template]);

  useEffect(() => {
    if (!open || focus !== 'project') return;
    // 等弹窗挂上、名称框 autoFocus 之后再展开「关联项目」
    const h = requestAnimationFrame(() => {
      projectRef.current?.focus();
      projectRef.current?.click();
    });
    return () => cancelAnimationFrame(h);
  }, [open, focus]);

  const dirty = JSON.stringify(form) !== initial.current || scheduleAdded;
  const close = async () => {
    if (busy) return;
    if (dirty && !(await confirm({
      title: t(editing ? 'dialog.discardTitle' : 'dialog.discardCreateTitle'), description: t('dialog.discardDescription'),
      confirmText: t('dialog.discardConfirm'), cancelText: t('dialog.keepEditing'), confirmVariant: 'destructive',
    }))) return;
    onOpenChange(false);
  };
  const guard = (event: Event) => {
    event.preventDefault();
    void close();
  };

  const pickTemplate = (tpl: Template) => {
    setForm((f) => fromTemplate(tpl, f));
    setEditorKey((k) => k + 1);
    setView('blank');
  };

  const titleMissing = form.title.trim() === '';
  const assigneeMissing = form.assignee === '';
  const scheduleMissing = editingSchedule && form.kind === 'schedule' && !form.schedule.cron.trim();
  const scheduleBody = { cron_expression: form.schedule.cron.trim(), timezone: form.schedule.timezone.trim() };
  const scheduleChanged = existingSchedule !== null
    ? form.schedule.cron.trim() !== (existingSchedule.cron_expression ?? '') || form.schedule.timezone.trim() !== (existingSchedule.timezone ?? '')
    : scheduleAdded;

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    if (titleMissing || assigneeMissing || scheduleMissing) {
      setShowErrors(true);
      return;
    }
    const [assigneeType, assigneeId] = form.assignee.split(':');
    const body: Record<string, unknown> = {
      title: form.title.trim(), description: form.runbook, assignee_type: assigneeType, assignee_id: assigneeId,
      project_id: form.projectId || null, execution_mode: form.mode, issue_title_template: form.titleTemplate,
      // 已不在空间成员里的人服务端会拒绝（400），只发还在的
      // 已离开空间的成员服务端会拒；成员名单还没取到时原样提交，别把订阅人清空
      subscriber_ids: data.members.length
        ? form.subscribers.filter((id) => data.members.some((m) => m.user_id === id))
        : form.subscribers,
    };
    setBusy(true);
    setError('');
    try {
      let saved: Autopilot;
      if (editing) {
        // 时间表和自动化是两次请求：时间表先写，cron 或时区不合法时整次保存都不落；
        // 时间表写成功、自动化那步失败时时间表已经生效，提示里说明，重试不再重复写时间表
        const scheduleKey = JSON.stringify(scheduleBody);
        if (scheduleChanged && scheduleWritten.current !== scheduleKey) {
          const triggers = `${autopilotPath(editing.id)}/triggers`;
          if (existingSchedule) await teamApi.patch(`${triggers}/${existingSchedule.id}`, scheduleBody);
          else await teamApi.post(triggers, { kind: 'schedule', ...scheduleBody });
          scheduleWritten.current = scheduleKey;
        }
        saved = await teamApi.patch<Autopilot>(autopilotPath(editing.id), body);
      } else {
        body.triggers = [form.kind === 'schedule'
          ? { kind: form.kind, ...scheduleBody }
          : { kind: form.kind }];
        saved = await teamApi.post<Autopilot>(autopilotsPath(spaceId), body);
        rememberTokens(saved.triggers);
      }
      onOpenChange(false);
      onSaved(saved);
    } catch (e) {
      const text = autopilotErrorText(t, e);
      setError(scheduleWritten.current ? t('dialog.scheduleSavedOnly', { error: text }) : text);
    } finally {
      setBusy(false);
    }
  };

  const [aType, aId] = form.assignee ? form.assignee.split(':') : ['', ''];
  const assigneeName = aType === 'squad'
    ? data.squads.find((s) => s.id === aId)?.name
    : data.employees.find((e) => e.id === aId)?.name ?? (editing ? editing.assignee_name : undefined);
  const employeeAvatar = (e: TeamEmployeeLite) => <ActorFace type="employee" id={e.id} name={e.name} />;
  const assigneeOptions = [
    ...invocable.map((e) => ({ value: `employee:${e.id}`, label: e.name, group: t('dialog.employees'), icon: employeeAvatar(e) })),
    ...data.squads.map((s) => ({ value: `squad:${s.id}`, label: s.name, group: t('dialog.squads'),
      icon: <ActorFace name={s.name} type="squad" id={s.id} /> })),
  ];
  const selectedEmployee = aType === 'employee' ? data.employees.find((e) => e.id === aId) : undefined;
  const project = data.projects.find((p) => p.id === form.projectId);
  const memberName = (m: SpaceMember) => m.display_name || m.username;
  const subscribed = data.members.filter((m) => form.subscribers.includes(m.user_id));
  const formId = 'team-autopilot-form';

  return (
    <Dialog.Root open={open} onOpenChange={(v) => (v ? onOpenChange(true) : void close())}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          aria-describedby={undefined}
          onEscapeKeyDown={guard}
          onPointerDownOutside={guard}
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-[min(750px,calc(100vh-48px))] w-[1070px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
          style={WINDOW_NO_DRAG_STYLE}
          onKeyDown={(e) => {
            // 只在表单页提交（「模板」页没有表单）；输入法选词的回车不算
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && view === 'blank' && !e.nativeEvent.isComposing) void submit();
          }}
        >
          <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border-default)] py-2.5 pl-5 pr-3 text-13">
            <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--surface-chip)]">
              <Zap size={13} className="text-[var(--text-primary)]" />
            </span>
            <Dialog.Title className="shrink-0 font-medium text-[var(--msg-assistant-text)]">
              {editing ? t('dialog.editTitle') : t('dialog.createTitle')}
            </Dialog.Title>
            {data.spaceName && (
              <>
                <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />
                <span className="min-w-0 truncate text-[var(--cmd-palette-item-meta)]">{data.spaceName}</span>
              </>
            )}
            <span className="flex-1" />
            {!editing && (
              <SegmentedControl aria-label={t('dialog.start')} value={view} onValueChange={setView} className="shrink-0"
                options={[{ value: 'blank', label: t('dialog.blank') }, { value: 'templates', label: t('dialog.fromTemplate') }]} />
            )}
            <button type="button" aria-label={t('dialog.close')} className={DIALOG_ICON_BUTTON} onClick={() => void close()}>
              <X size={16} />
            </button>
          </header>

          {view === 'templates' ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
              <TemplateGrid large onPick={pickTemplate} />
            </div>
          ) : (
            <form id={formId} noValidate onSubmit={submit}
              className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden">
              <div className="flex min-h-0 min-w-0 flex-none flex-col border-b border-[var(--border-default)] md:flex-1 md:border-b-0 md:border-r">
                <div className="shrink-0 px-6 pb-3 pt-5">
                  <input autoFocus aria-label={t('dialog.name')} value={form.title} maxLength={256}
                    placeholder={t('dialog.namePlaceholder')} onChange={(e) => set('title', e.target.value)}
                    className="w-full bg-transparent text-[22px] font-semibold leading-tight text-[var(--msg-assistant-text)] outline-none placeholder:text-[var(--text-placeholder)]" />
                  {showErrors && titleMissing && (
                    <p role="alert" className="mt-1.5 text-12 text-[var(--error-fg)]">{t('dialog.titleRequired')}</p>
                  )}
                </div>
                <div className="shrink-0 px-6">
                  <GroupLabel>{t('dialog.runbook')}</GroupLabel>
                </div>
                <div className="relative flex min-h-[220px] flex-1 flex-col px-6 pb-6">
                  <div role="group" aria-label={t('dialog.runbook')}
                    className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-4 py-3 focus-within:border-[var(--settings-source-meta)]">
                    <Suspense fallback={<div className="min-h-[180px]" />}>
                      <RunbookEditor key={editorKey} spaceId={spaceId} initial={form.runbook} onChange={(md) => set('runbook', md)} />
                    </Suspense>
                  </div>
                </div>
              </div>

              {/* 底部多留一截（约底栏高度），滚到底时「接下来」最后一行不贴着底栏；顶部内边距放在第一组上，
                  各组标题吸顶时正好贴着栏顶 */}
              <aside className="flex w-full shrink-0 flex-col gap-5 bg-[var(--surface-hover-soft)] px-5 pb-16 md:w-[340px] md:overflow-y-auto lg:w-[380px]">
                <div className="pt-5">
                  <GroupLabel sticky>{t('dialog.assignee')}</GroupLabel>
                  <OptionsPicker ariaLabel={t('dialog.assignee')} options={assigneeOptions} selected={[form.assignee]}
                    width={TRIGGER_WIDTH} onSelect={(v) => set('assignee', v)}
                    trigger={
                      <FieldButton placeholder={!assigneeName}
                        icon={aType === 'squad' ? <ActorFace name={assigneeName ?? ''} type="squad" id={aId} />
                          : selectedEmployee ? employeeAvatar(selectedEmployee) : undefined}
                        label={assigneeName || t('dialog.assigneePlaceholder')} />
                    } />
                  {showErrors && assigneeMissing && (
                    <p role="alert" className="mt-1.5 text-12 text-[var(--error-fg)]">{t('dialog.assigneeRequired')}</p>
                  )}
                </div>

                <div>
                  <GroupLabel sticky>{t('dialog.project')}</GroupLabel>
                  <OptionsPicker ariaLabel={t('dialog.project')} width={TRIGGER_WIDTH} wrapLabels selected={[form.projectId || 'none']}
                    options={[{ value: 'none', label: t('dialog.noProject') }, ...data.projects.map((p) => ({ value: p.id, label: p.title }))]}
                    onSelect={(v) => set('projectId', v === 'none' ? '' : v)}
                    trigger={<FieldButton ref={projectRef} placeholder={!project} icon={<FolderKanban size={14} />}
                      label={project?.title ?? t('dialog.noProject')} />} />
                </div>

                <div>
                  <GroupLabel sticky>{t('dialog.outputMode')}</GroupLabel>
                  <SegmentedControl aria-label={t('dialog.outputMode')} value={form.mode} onValueChange={(v) => set('mode', v)}
                    fullWidth options={[
                      { value: 'create_issue', label: t('mode.create_issue') },
                      { value: 'run_only', label: t('mode.run_only') },
                    ]} />
                </div>

                {form.mode === 'create_issue' && (
                  <>
                    <div>
                      <GroupLabel sticky hint={t('dialog.titleTemplateHint')}>{t('dialog.titleTemplate')}</GroupLabel>
                      <Input size="md" inputClassName="text-14" aria-label={t('dialog.titleTemplate')} value={form.titleTemplate} maxLength={256}
                        placeholder={t('dialog.titleTemplatePlaceholder')} onChange={(v) => set('titleTemplate', v)} />
                    </div>
                    <div>
                      <GroupLabel sticky>{t('dialog.subscribers')}</GroupLabel>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {subscribed.map((m) => (
                          <span key={m.user_id}
                            className="inline-flex h-7 items-center gap-1.5 rounded-full bg-[var(--chat-input-chip-bg)] pl-1.5 pr-1 text-12">
                            <ActorAvatar name={memberName(m)} type="member" id={m.user_id} />
                            {memberName(m)}
                            <button type="button" aria-label={t('dialog.removeSubscriber', { name: memberName(m) })}
                              className="rounded-full p-0.5 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                              onClick={() => set('subscribers', form.subscribers.filter((x) => x !== m.user_id))}>
                              <X size={12} />
                            </button>
                          </span>
                        ))}
                        <OptionsPicker ariaLabel={t('dialog.addSubscriber')} multiple width="w-64"
                          selected={form.subscribers}
                          options={data.members.map((m) => ({ value: m.user_id, label: memberName(m), icon: <ActorFace name={memberName(m)} type="member" id={m.user_id} /> }))}
                          onSelect={(id) => set('subscribers', form.subscribers.includes(id)
                            ? form.subscribers.filter((x) => x !== id) : [...form.subscribers, id])}
                          trigger={
                            <button type="button"
                              className="inline-flex h-7 items-center gap-1 rounded-full border border-dashed border-[var(--cmd-palette-border)] px-2.5 text-12 text-[var(--cmd-palette-item-meta)] hover:text-[var(--msg-assistant-text)]">
                              <Plus size={12} />{t('dialog.addSubscriber')}
                            </button>
                          } />
                      </div>
                    </div>
                  </>
                )}

                {!editing && (
                  <div className="flex flex-col gap-5">
                    <div>
                      <GroupLabel sticky>{t('dialog.trigger')}</GroupLabel>
                      <SegmentedControl aria-label={t('dialog.trigger')} value={form.kind} onValueChange={(v) => set('kind', v)}
                        fullWidth options={[
                          { value: 'schedule', label: <span className="inline-flex items-center gap-1.5"><Clock size={13} />{t('triggerKind.schedule')}</span> },
                          { value: 'webhook', label: <span className="inline-flex items-center gap-1.5"><Webhook size={13} />{t('triggerKind.webhook')}</span> },
                        ]} />
                    </div>
                    {form.kind === 'schedule' ? (
                      <div>
                        <GroupLabel sticky>{t('triggerKind.schedule')}</GroupLabel>
                        <ScheduleEditor spaceId={spaceId} value={form.schedule} onChange={(v) => set('schedule', v)} />
                      </div>
                    ) : null}
                  </div>
                )}

                {editing && (
                  <div>
                    <GroupLabel sticky>{t('triggerKind.schedule')}</GroupLabel>
                    {scheduleLocked ? (
                      <p className="rounded-xl bg-[var(--surface-elevated)] px-3 py-2 text-13 text-muted-foreground">
                        {t('dialog.scheduleMultiple', { count: schedules.length })}
                      </p>
                    ) : editingSchedule ? (
                      <ScheduleEditor spaceId={spaceId} value={form.schedule} onChange={(v) => set('schedule', v)} />
                    ) : (
                      <div className="flex flex-col items-start gap-2 rounded-xl bg-[var(--surface-elevated)] px-3 py-2.5">
                        <p className="text-13 text-muted-foreground">
                          {editing.triggers.length > 0 ? t('dialog.webhookEditHint') : t('dialog.scheduleEmpty')}
                        </p>
                        {editing.triggers.length === 0 && (
                          <Button type="button" variant="secondary" size="sm" onClick={() => setScheduleAdded(true)}>
                            <Plus size={13} />{t('dialog.scheduleAdd')}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </aside>
            </form>
          )}

          <footer className="flex shrink-0 items-center gap-2 border-t border-[var(--border-default)] px-5 py-3">
            <div className="flex-1" />
            {error && <span role="alert" className="min-w-0 truncate text-12 text-[var(--error-fg)]">{error}</span>}
            <Button type="button" variant="secondary" size="md" onClick={() => void close()}>{t('common.cancel')}</Button>
            <Button type="submit" form={formId} variant="cta" size="md" loading={busy} disabled={view === 'templates'}>
              {editing ? t('common.save') : t('dialog.create')}
            </Button>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
