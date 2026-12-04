/**
 * 新建项目（照 Multica 建项目对话框，遮罩、宽度、标题区、底栏和「新建任务」一致）：图标按钮 + 大号名称、描述，
 * 一行属性按钮（状态、优先级、负责人、起止日期），描述和项目详情的描述同一个所见即所得编辑器（`@`、任务编号都一样），资源直接在对话框里添加（不再叠第二层弹窗；
 * 内嵌表单的按钮叫「移除此资源 / 完成」，和底部「取消 / 创建」分开）。表单里填好、没点「完成」的资源也随「创建」一起提交，
 * 表单下面写明这一点；Git 地址格式不对时「创建」不可点。Ctrl/⌘ + 回车创建。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Ellipsis, Plus, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useMenuExitSelection } from '@/components/ui/useMenuExitSelection';

import { teamApi } from '../api';
import { resolveIssueRef } from '../issues/detail/CommentComposer';
import { useMentionPicker } from '../issues/detail/useMentionPicker';
import { DialogHeader } from '../issues/DialogHeader';
import { DateChip } from '../issues/pickers';
import { TeamTip } from '../components/TeamTip';
import { LeadPicker, ProjectIconPicker, ProjectPriorityPicker, ProjectStatusPicker } from './pickers';
import { useSpace } from '../spaces/useSpace';
import { type Actor, type ProjectPriority, type ProjectStatus, type ProjectVisibility, type ResourceInput, type TeamProject, canManageSshMachine, parseLeadKey } from './model';
import { ResourceForm } from './ResourceDialog';
import { ResourceRow } from './ResourcesSection';
import { ProjectAccessDraft } from './ProjectAccess';

const CommentEditor = lazy(() => import('../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

const SUBMIT_KEYS = window.electronAPI?.platform === 'darwin' ? '⌘ ↵' : 'Ctrl ↵';
type ExtraProperty = 'lead' | 'start' | 'due';
const PICKER_KEYS = { lead: 0, start: 0, due: 0 };

export function CreateProjectDialog({
  open,
  onOpenChange,
  spaceId,
  actors,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  actors: Actor[];
  onCreated: (project: TeamProject) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [title, setTitle] = useState('');
  const [icon, setIcon] = useState('');
  const [description, setDescription] = useState('');
  /** 换一份描述（每次打开）时重建编辑器 */
  const [editorKey, setEditorKey] = useState(0);
  const picker = useMentionPicker({ spaceId, placement: 'below' });
  const [status, setStatus] = useState<ProjectStatus>('planned');
  const [priority, setPriority] = useState<ProjectPriority>('none');
  const [lead, setLead] = useState('');
  const [visibility, setVisibility] = useState<ProjectVisibility>('workspace');
  const [members, setMembers] = useState<string[]>([]);
  const [extra, setExtra] = useState<ExtraProperty | null>(null);
  const [pickerKeys, setPickerKeys] = useState(PICKER_KEYS);
  const [startDate, setStartDate] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [resources, setResources] = useState<ResourceInput[]>([]);
  const [addingResource, setAddingResource] = useState(false);
  /** 内嵌表单里填着、还没点「完成」的资源，和它的 Git 地址格式是否不对 */
  const [draft, setDraft] = useState<{ input: ResourceInput | null; invalid: boolean }>({ input: null, invalid: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dialogContent, setDialogContent] = useState<HTMLDivElement | null>(null);
  const extraMenu = useMenuExitSelection(open ? spaceId : null, (field: ExtraProperty) => {
    // defaultOpen is read on mount, including when the user picks the same item after Escape.
    setPickerKeys((keys) => ({ ...keys, [field]: keys[field] + 1 }));
    setExtra(field);
  });

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setIcon('');
    setDescription('');
    setEditorKey((k) => k + 1);
    setStatus('planned');
    setPriority('none');
    setLead('');
    setVisibility('workspace');
    setMembers([]);
    setExtra(null);
    setPickerKeys(PICKER_KEYS);
    setStartDate(null);
    setDueDate(null);
    setResources([]);
    setAddingResource(false);
    setError('');
  }, [open]);
  const pending = addingResource ? draft : { input: null, invalid: false };
  // SSH 机器按「将要建的项目」的负责人判（服务端建项目时也是这么判的）
  const { space, myId } = useSpace(spaceId);
  const canManageSsh = canManageSshMachine(space?.role, parseLeadKey(lead), myId);
  const titleMissing = !title.trim();
  const canCreate = !titleMissing && !busy && !pending.invalid;
  const titleRef = useRef<HTMLInputElement>(null);

  // 同一次按键会同时触发标题框和弹窗的 Enter 处理：busy 是下一次渲染才生效的 state，挡不住第二次，用 ref 同步拦
  const submitting = useRef(false);
  const submit = async () => {
    if (!canCreate || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const project = await teamApi.post<TeamProject>(`/team/v1/spaces/${spaceId}/projects`, {
        title: title.trim(),
        icon: icon.trim(),
        description,
        status,
        priority,
        ...parseLeadKey(lead),
        start_date: startDate,
        due_date: dueDate,
        visibility,
        ...(visibility === 'private' ? { member_ids: members } : {}),
        resources: pending.input ? [...resources, pending.input] : resources,
      });
      onOpenChange(false);
      onCreated(project);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          ref={setDialogContent}
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[80vh] w-[760px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit();
          }}
        >
          <DialogHeader title={t('page.new')} />
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-6 pb-3">
            <div className="flex items-center gap-2">
              <ProjectIconPicker value={icon} onChange={setIcon} />
              <input
                ref={titleRef}
                autoFocus
                aria-label={t('field.title')}
                placeholder={t('create.titlePlaceholder')}
                className="min-w-0 flex-1 bg-transparent py-1 text-lg font-medium outline-none placeholder:text-[var(--chat-input-placeholder-subtle)]"
                value={title}
                maxLength={256}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
                }}
              />
            </div>
            <Suspense fallback={<div className="min-h-[72px]" />}>
              <CommentEditor
                key={editorKey}
                ref={picker.editor}
                lists
                initial=""
                label={t('field.description')}
                placeholder={t('create.descriptionPlaceholder')}
                className="min-h-[72px] p-1 text-sm"
                onChange={setDescription}
                onTrigger={picker.onTrigger}
                onKeyDown={(e) => picker.onKeyDown(e)}
                resolveIssueRef={(ref) => resolveIssueRef(spaceId, ref)}
              />
            </Suspense>

            {(resources.length > 0 || addingResource) && <div className="mt-2 flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--text-secondary)]">{t('resource.title')}</span>
              {!addingResource && (
                <Button variant="secondary" size="xs" compact onClick={() => setAddingResource(true)}>
                  <Plus size={12} /> {t('resource.add')}
                </Button>
              )}
            </div>}
            {resources.length > 0 && (
              <ul className="space-y-1.5 pl-1">
                {resources.map((res, i) => (
                  <li key={i}>
                    <ResourceRow
                      res={res}
                      actions={
                        <button
                          type="button"
                          aria-label={t('action.remove')}
                          className="rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                          onClick={() => setResources((list) => list.filter((_, j) => j !== i))}
                        >
                          <X size={14} />
                        </button>
                      }
                    />
                  </li>
                ))}
              </ul>
            )}
            {addingResource && (
              <div role="group" aria-label={t('resource.add')} className="rounded-lg border border-[var(--border-default)] p-3">
                <ResourceForm
                  spaceId={spaceId}
                  onSubmit={async (input) => setResources((list) => [...list, input])}
                  onDone={() => setAddingResource(false)}
                  cancelLabel={t('resource.discard')}
                  submitLabel={t('resource.done')}
                  onDraft={(input, invalid) => setDraft({ input, invalid })}
                  canManageSsh={canManageSsh}
                />
              </div>
            )}
          </div>
          <div className="relative h-0">{picker.popup}</div>
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-[var(--border-default)] px-5 py-2">
            <ProjectStatusPicker value={status} onChange={setStatus} />
            <ProjectPriorityPicker value={priority} onChange={setPriority} />
            <ProjectAccessDraft spaceId={spaceId} value={visibility} onChange={setVisibility} portalContainer={dialogContent}
              memberIds={members} onMembersChange={setMembers}
              requiredIds={[myId, parseLeadKey(lead).lead_type === 'member' ? parseLeadKey(lead).lead_id : null]
                .filter((id): id is string => Boolean(id))} />
            {(lead || extra === 'lead') && <LeadPicker key={`lead-${pickerKeys.lead}`} actors={actors} value={lead} defaultOpen={extra === 'lead'}
              onChange={(value) => { setLead(value); setExtra(null); }} />}
            {(startDate || extra === 'start') && <DateChip key={`start-${pickerKeys.start}`} start label={t('field.startDate')} value={startDate}
              defaultOpen={extra === 'start'} onChange={(value) => { setStartDate(value); setExtra(null); }} />}
            {(dueDate || extra === 'due') && <DateChip key={`due-${pickerKeys.due}`} label={t('field.dueDate')} value={dueDate}
              defaultOpen={extra === 'due'} onChange={(value) => { setDueDate(value); setExtra(null); }} />}
            {(!lead || !startDate || !dueDate || !resources.length) && <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" tone="quiet" size="sm" compact aria-label={t('create.moreProperties')}><Ellipsis size={15} /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="z-[10001]" onCloseAutoFocus={extraMenu.onCloseAutoFocus}>
                {!lead && <DropdownMenuItem onSelect={() => extraMenu.queueSelection('lead')}>{t('field.lead')}</DropdownMenuItem>}
                {!startDate && <DropdownMenuItem onSelect={() => extraMenu.queueSelection('start')}>{t('field.startDate')}</DropdownMenuItem>}
                {!dueDate && <DropdownMenuItem onSelect={() => extraMenu.queueSelection('due')}>{t('field.dueDate')}</DropdownMenuItem>}
                {!resources.length && <DropdownMenuItem onSelect={() => setAddingResource(true)}>{t('resource.add')}</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 px-5 pb-4 pt-2">
            {error ? <span className="mr-auto text-xs text-[var(--error-fg)]">{error}</span> : <span className="mr-auto" />}
            <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
              {t('action.cancel')}
            </Button>
            {/* 名称为空：按钮用 aria-disabled，悬停照样出提示，点一下把焦点送回名称框（照 CreateIssueDialog） */}
            <TeamTip text={titleMissing ? t('create.titleRequired') : null}>
              <Button
                variant="cta"
                size="md"
                aria-label={t('action.create')}
                aria-disabled={titleMissing || undefined}
                disabled={!titleMissing && !canCreate}
                loading={busy}
                onClick={() => (titleMissing ? titleRef.current?.focus() : void submit())}
              >
                <span>{t('action.create')}</span>
                <kbd aria-hidden className="rounded border border-current/50 px-1 font-sans text-[11px] opacity-90">
                  {SUBMIT_KEYS}
                </kbd>
              </Button>
            </TeamTip>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
