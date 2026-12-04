/**
 * 新建任务对话框（版式照 Solo「创建自动化」，行为照 Multica create-issue）：标题、描述（和评论同一个编辑器的所见即所得模式：
 * 列表、代码块、行内代码，存下来的 Markdown 和详情页渲染一致，见 comments/richMarkdown）、状态、优先级、负责人、项目、父任务、阶段、日期、标签、附件。
 * 标题和描述在同一个滚动区，弹窗随内容长高，到视口 80% 后整体滚；属性行和按钮固定在底部。
 * 右上角展开 / 关闭；底部「继续创建」开关、Ctrl+Enter 创建。负责人选了数字员工 / 小队时，属性行上方一行小字说建好后会不会马上开始
 * （照 Multica CreateRunHint：按服务端触发预览说，不弹确认、不拦提交；想先不开始就把状态放到待规划）；没选负责人、项目工作流的
 * 起始列会交给某人时，这一行写「创建后交给 X」（照 Multica WorkflowHandoffHint）。
 * `defaults` 预填（看板某列、子任务的父任务、项目详情的项目）；不带预填打开时恢复上次没提交的草稿：照 Multica 没有「取消」，
 * 右上角 × / Esc 关掉就是存草稿；再打开时顶部写「已恢复上次没提交的草稿 · 40 分钟前保存」、旁边「丢弃草稿」，标题全选，接着打字不会接在旧草稿后面。
 * 两种模式是同一份草稿（照 Multica draft-store：手动的标题 / 描述 / 属性和数字员工模式的那段话存在一起）：「丢弃草稿」和建好都两边一起清掉。
 * 恢复出来的字只在写它的那种模式里自动填上：打开时当前模式这边没字、另一种模式那边有字，或者没改过恢复的内容就切到另一种模式，
 * 都不自动带过去，顶部换成一条「有一份未提交的草稿（40 分钟前）[恢复] [丢弃]」；点「恢复」才带进当前模式，不理它直接写就当重新开始、旧的那份不要了。
 * 草稿把已上传的附件（描述里嵌的图、附件小条里的文件）一起存，恢复后创建照样挂到新任务上。
 * 粘贴 / 拖进描述的图片在光标处放上传占位、传完换成图片（嵌入附件）；回形针选的、拖到描述以外地方的文件（含图片）和粘贴 / 拖进描述的非图片文件
 * 进底部回形针右边的附件小条（普通附件，见 ADR-0044）。有没传完的都不能创建。
 * 草稿里没写字（标题、描述、那段话都空）就不恢复，重新从「待办」开始：只改过状态 / 负责人的空草稿不会悄悄带到下一次。
 * 建好后由调用方提示（`useIssueCreatedToast`：「已创建 UX-n · 查看」），留在当前页面。开「继续创建」时照 Multica resetForNextIssue：
 * 留状态、父任务、阶段、负责人和打开时的预填（下一条接着用），项目、标题、描述、优先级、日期、标签、附件清空。
 *
 * 底部可切到「用数字员工创建」（Multica Create with agent）：一个大输入框写要做什么、选数字员工或小队，
 * 提交给 `issues/quick-create`，由它起标题、填属性；结果进收件箱。大输入框和描述一样能 @、打任务编号变提及、粘贴图片原位（数字员工建任务时才挂到新任务上）。默认手动，记住上次切到的模式；
 * 两种模式互切时带过去已写的内容、项目、优先级、截止日期；手动选的负责人带去当「由谁创建」，反过来不带：手动模式的负责人
 * 只能是手动选的（默认无负责人），不会因为在数字员工模式里转了一圈就悄悄派给数字员工。从看板某列打开（预填了状态）总是手动。
 * 从父任务打开时预填其负责人。手动复制的标签、开始日期和自定义属性留在手动草稿。
 *
 * 从评论创建子任务（`anchorCommentId`，照 Multica 从评论菜单打开 quick-create）：默认「用数字员工创建」，父任务固定是来源任务；
 * 打开时取来源预览（detail/SourceContext 的预览卡片），两种模式都提交到 `comments/{id}/sub-issues`，带上预览的 token；
 * 来源在预览后变了服务端回 409，这里重取预览、提示再提交一次。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ArrowLeftRight, CalendarDays, CalendarPlus, CircleUser, FolderKanban, GitBranch, History, Maximize2, MoreHorizontal, Minimize2, Tag } from 'lucide-react';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useMenuExitSelection } from '@/components/ui/useMenuExitSelection';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { formatAbsolute, formatRelative } from '@/hooks/useRelativeTime';
import { toast } from '@/lib/toast';
import { TruncatedTooltip } from '@/components/ui/truncated-tooltip';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { propertyText } from '../issue-views/display';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { issueDetailOptions } from '../query/issueDetail';
import { refreshCreatedIssue } from '../query/issueUpdaters';
import { CreateHandoffHint } from '../workflows/CreateHandoffHint';
import { AttachmentTray, FileDropOverlay, FileUploadButton, uploadFiles, useFileDropZone, useTrayUploads, type UploadedBlob } from './attachments';
import { resolveIssueRef } from './detail/CommentComposer';
import { useMentionPicker } from './detail/useMentionPicker';
import { SourceContextPreviewCard, useSourceContextFailure } from './detail/SourceContext';
import { isAgentAssignee, useIssueCatalog } from './catalog';
import { MANUAL_CREATE_FIELDS, QUICK_CREATE_FIELDS, useCreateFields, type ManualCreateField } from './createFields';
import { TeamTip } from '../components/TeamTip';
import { DIALOG_ICON_BUTTON, DialogHeader } from './DialogHeader';
import { hasWords, issueDrafts, manualWords, type SpaceDraft } from './draftStore';
import { PriorityIcon, StatusIcon } from './icons';
import { ActorFace } from '../avatar/ActorAvatar';
import { AssigneePicker, DateChip, LabelPicker, OptionsPicker, PriorityPicker, ProjectPicker, PropertyButton, PropertyEditor, squadBlocked, StageField, StatusPicker, useAssigneeOptions, useRecordAssigneePick } from './pickers';
import { useIssueDispatchNotice } from './runConfirm';
import type { ActorType, IssuePriority, IssueWriteResult, SourceContextPreview, TeamIssue } from './types';
import { useIssues } from './useIssues';
import { TOAST_READ_MS } from '../components/motion';

export interface IssueDraft {
  title: string;
  description: string;
  status: string;
  priority: IssuePriority;
  assignee_type: ActorType | null;
  assignee_id: string | null;
  project_id: string | null;
  parent_id: string | null;
  stage: number | null;
  start_date: string | null;
  due_date: string | null;
  label_ids: string[];
  properties?: Record<string, unknown>;
}

const EMPTY: IssueDraft = {
  title: '',
  description: '',
  status: 'todo',
  priority: 'none',
  assignee_type: null,
  assignee_id: null,
  project_id: null,
  parent_id: null,
  stage: null,
  start_date: null,
  due_date: null,
  label_ids: [],
};

// 编辑器连带 Markdown 渲染器（提及解析在 mentions 里），按需加载，不拖进每个引用新建对话框的页面（命令面板、侧栏）
const CommentEditor = lazy(() => import('../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

const SUBMIT_KEYS = window.electronAPI?.platform === 'darwin' ? '⌘ ↵' : 'Ctrl ↵';

type CreateMode = 'manual' | 'agent';
type QuickActor = { type: 'employee' | 'squad'; id: string };

const MODE_KEY = 'kwork.team.createIssueMode';
const actorKey = (spaceId: string) => `kwork.team.quickCreateActor.${spaceId}`;

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // localStorage 不可用就不记
  }
}

/**
 * 建好后会不会马上开始（照 Multica CreateRunHint）：按服务端触发预览（`issues/trigger-preview`，和写入同一套判定），
 * 结果回来前不显示，免得先闪一句「不会开始」。
 */
function CreateRunHint({ spaceId, draft }: { spaceId: string; draft: IssueDraft }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const { status, assignee_type: type, assignee_id: id, project_id: projectId } = draft;
  const agentLike = isAgentAssignee(type) && !!id;
  const [willStart, setWillStart] = useState<boolean | null>(null);
  useEffect(() => {
    setWillStart(null);
    if (!agentLike) return;
    let live = true;
    teamApi
      .post<{ total_count?: number }>(`/team/v1/spaces/${spaceId}/issues/trigger-preview`, {
        is_create: true,
        status,
        assignee_type: type,
        assignee_id: id,
        project_id: projectId,
      })
      .then((r) => live && setWillStart((r?.total_count ?? 0) > 0))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [spaceId, agentLike, status, type, id, projectId]);
  if (!agentLike || willStart === null) return null;
  const name = catalog.actorName(type, id);
  const text = !willStart
    ? t('runConfirm.createParked')
    : t(type === 'squad' ? 'runConfirm.createWillStartSquad' : 'runConfirm.createWillStart', { name });
  return (
    <div aria-live="polite" data-testid="create-run-hint" className="flex shrink-0 items-center gap-1.5 px-6 pb-1 text-xs text-[var(--text-secondary)]">
      <ActorFace name={name} type={type as ActorType} id={id} />
      <span className="truncate">{text}</span>
    </div>
  );
}

/** 选哪位数字员工 / 哪个小队来建（只列能让它干活的；小队按 leader 判断） */
function QuickActorPicker({ value, onChange, showSelected }: { value: QuickActor | null; onChange: (a: QuickActor) => void; showSelected: boolean }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const options = [
    ...catalog.employees
      .filter((e) => !e.archived_at)
      .map((e) => ({
        value: `employee:${e.id}`,
        label: e.name,
        group: t('assignee.employees'),
        icon: <ActorFace name={e.name} type="employee" id={e.id} />,
        disabled: e.can_invoke === false,
        hint: e.can_invoke === false ? t('assignee.noAccess') : undefined,
      })),
    ...catalog.squads
      .filter((s) => !s.archived_at)
      .map((s) => ({
        value: `squad:${s.id}`,
        label: s.name,
        group: t('assignee.squads'),
        icon: <ActorFace name={s.name} type="squad" id={s.id} />,
        disabled: squadBlocked(catalog.employees, s),
        hint: squadBlocked(catalog.employees, s) ? t('assignee.noAccess') : undefined,
      })),
  ];
  const name = value ? catalog.actorName(value.type, value.id) : '';
  return (
    <OptionsPicker
      ariaLabel={t('quick.actor')}
      options={options}
      selected={value ? [`${value.type}:${value.id}`] : []}
      onSelect={(v) => {
        const [type, ...rest] = v.split(':');
        onChange({ type: type as QuickActor['type'], id: rest.join(':') });
      }}
      trigger={
        <PropertyButton
          icon={showSelected && value ? <><ActorFace name={name} type={value.type} id={value.id} /><ChevronDown size={13} /></> : <ChevronDown size={13} />}
          label={showSelected ? name || undefined : undefined}
        />
      }
    />
  );
}

function ParentPicker({
  spaceId,
  value,
  onChange,
  enabled,
}: {
  spaceId: string;
  value: string | null;
  onChange: (id: string | null) => void;
  enabled: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const { issues } = useIssues(spaceId, { sort: 'updated_at', direction: 'desc' }, { enabled });
  const current = issues.find((i) => i.id === value);
  return (
    <OptionsPicker
      modal
      ariaLabel={t('field.parent')}
      options={[
        { value: 'none', label: t('parent.none') },
        ...issues.map((i) => ({ value: i.id, label: `${i.identifier} ${i.title}` })),
      ]}
      selected={[value ?? 'none']}
      onSelect={(v) => onChange(v === 'none' ? null : v)}
      trigger={
        <PropertyButton
          icon={<GitBranch className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />}
          label={current ? `${current.identifier} ${current.title}` : value ? value : undefined}
          placeholder={t('parent.none')}
        />
      }
    />
  );
}

/** 409 ``active_duplicate_issue`` 带回的那条已有任务 */
type DuplicateIssue = { id: string; identifier: string; title: string };

function ParentFieldPicker({ parent, apply, disabled }: {
  parent: TeamIssue;
  apply: (update: (draft: IssueDraft) => IssueDraft) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const { actorName, members, properties } = useIssueCatalog();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const fields: { key: string; label: string; value: string; update: (draft: IssueDraft) => IssueDraft }[] = [
    { key: 'priority', label: t('field.priority'), value: t(`priority.${parent.priority}`),
      update: (draft) => ({ ...draft, priority: parent.priority }) },
    { key: 'labels', label: t('field.labels'), value: parent.labels.map((label) => label.name).join(', ') || t('label.none'),
      update: (draft) => ({ ...draft, label_ids: parent.labels.map((label) => label.id) }) },
  ];
  for (const field of ['start_date', 'due_date'] as const) {
    const value = parent[field];
    if (value) fields.push({
      key: field, label: t(field === 'start_date' ? 'field.startDate' : 'field.dueDate'), value,
      update: (draft) => ({ ...draft, [field]: value }),
    });
  }
  for (const property of properties) {
    const value = parent.properties?.[property.id];
    if (property.archived_at || value == null) continue;
    if (property.type === 'actor' || property.type === 'multi_actor') {
      const refs = Array.isArray(value) ? value : [value];
      if (!refs.every((ref) => members.some((member) => ref === `member:${member.user_id}`))) continue;
    }
    fields.push({
      key: `property:${property.id}`, label: property.name, value: propertyText(property, value, actorName),
      update: (draft) => ({ ...draft, properties: { ...draft.properties, [property.id]: Array.isArray(value) ? [...value] : value } }),
    });
  }
  const chosen = fields.filter((field) => selected.includes(field.key));
  return (
    <Popover modal open={open} onOpenChange={(next) => {
      if (next) setSelected([]);
      setOpen(next);
    }}>
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="secondary" compact tone="quiet" disabled={disabled}>
          {t('create.copyParentFields')}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={t('create.copyParentFields')}
        className="z-[10001] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 p-3 text-xs"
        onKeyDown={(e) => e.stopPropagation()}
      >
        <p className="text-[var(--text-secondary)]">{t('create.copyParentDescription', { identifier: parent.identifier })}</p>
        <div className="max-h-48 overflow-y-auto">
          {fields.map(({ key, label, value }) => (
            <label key={key} className="flex min-w-0 cursor-pointer items-center gap-2 rounded px-1 py-1.5 hover:bg-[var(--surface-hover)]">
              <input type="checkbox" aria-label={label} checked={selected.includes(key)} onChange={(e) =>
                setSelected((old) => e.target.checked ? [...old, key] : old.filter((item) => item !== key))} />
              <span className="min-w-0 flex-1 break-words">{label}</span>
              <span className="min-w-0 max-w-[45%] break-words text-right text-[var(--text-secondary)]">{value}</span>
            </label>
          ))}
        </div>
        <p className="text-[var(--text-secondary)]">{t('create.copyParentManualOnly')}</p>
        <div className="flex justify-end gap-2">
          <Button type="button" size="xs" variant="secondary" compact tone="quiet" onClick={() => setOpen(false)}>
            {t('action.cancel')}
          </Button>
          <Button type="button" size="xs" variant="primary" compact disabled={!chosen.length || disabled} onClick={() => {
            apply((draft) => chosen.reduce((next, field) => field.update(next), draft));
            setOpen(false);
          }}>{t('create.applyParentFields', { count: chosen.length })}</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function readCreateIssueExpanded(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function CreateIssueDialog({
  spaceId,
  open,
  onOpenChange,
  defaults,
  copyFromParent,
  onCreated,
  anchorCommentId,
}: {
  spaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaults?: Partial<IssueDraft>;
  copyFromParent?: TeamIssue;
  onCreated?: (issue: TeamIssue) => void;
  /** 从这条评论创建子任务（带来源快照） */
  anchorCommentId?: string;
}) {
  const { t } = useTranslation('teamIssues');
  const showDispatchNotice = useIssueDispatchNotice();
  const common = useTranslation().t;
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const seededAssignee = copyFromParent && copyFromParent.id === defaults?.parent_id && copyFromParent.assignee_id && copyFromParent.assignee_type
    ? { assignee_type: copyFromParent.assignee_type, assignee_id: copyFromParent.assignee_id }
    : {};
  const initialDraft = { ...EMPTY, ...seededAssignee, ...defaults };
  const [draft, setDraft] = useState<IssueDraft>(initialDraft);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const parentQuery = useQuery({
    ...issueDetailOptions(draft.parent_id ?? ''),
    enabled: open && !!draft.parent_id,
  }, teamQueryClient);
  const parent = parentQuery.isError ? undefined : [parentQuery.data, copyFromParent]
    .find((candidate) => candidate && candidate.id === draft.parent_id && candidate.space_id === spaceId);
  const [files, setFilesState] = useState<UploadedBlob[]>([]);
  /** 增删附件：不带预填打开时同步进草稿（Esc 关掉再打开，正文里嵌的图和文件卡片都还在） */
  const setFiles = (update: (cur: UploadedBlob[]) => UploadedBlob[]) =>
    setFilesState((cur) => {
      const next = update(cur);
      if (keepDraft.current) issueDrafts.save(spaceId, { files: next });
      return next;
    });
  // 描述、数字员工创建那段话里的 @ 弹层和任务编号自动链接（和评论、详情页描述一样；两种模式的编辑器不同时存在，共用一个）
  const picker = useMentionPicker({ spaceId, placement: 'below' });
  // 回形针选的、拖进弹窗（描述以外的地方）的文件，和粘贴 / 拖进描述的非图片文件：进回形针右边的附件小条，随任务按非嵌入附件提交
  const tray = useTrayUploads(spaceId);
  const attach = (picked: File[]) => tray.add(picked, (blobs) => setFiles((cur) => [...cur, ...blobs]));
  /** 描述 / 那段话里有还没传完（或传失败还没移除）的粘贴文件：挡住创建 */
  const [uploadingInline, setUploadingInline] = useState(false);
  /** 附件小条或正文里还有没传完的：挡住创建 */
  const uploading = uploadingInline || tray.uploading;
  /**
   * 粘贴 / 拖进描述编辑器的单张图片：编辑器先放上传占位，传完原位换成图片（和任务描述、评论一样），
   * 标成「从正文嵌入」，创建时按 inline_attachment_ids 提交、不进附件小条。
   */
  const embedFile = async (file: File) => {
    let blob: UploadedBlob;
    try {
      [blob] = await uploadFiles(spaceId, [file]);
    } catch (e) {
      throw new Error(decodeTeamError(e).message);
    }
    setFiles((cur) => [...cur, { ...blob, embedded: true }]);
    return blob;
  };
  /** 提交的附件：附件小条里的，和正文（手动的描述、数字员工创建的那段话）里还引用着的嵌入图片 / 文件（嵌入后又从正文删掉的不带） */
  const attachmentIds = (text: string) => ({
    attachment_ids: files.filter((f) => !f.embedded).map((f) => f.id),
    inline_attachment_ids: files.filter((f) => f.embedded && text.includes(`attachment://${f.id}`)).map((f) => f.id),
  });
  const drop = useFileDropZone(attach, open);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const expandedKey = `team.createIssueExpanded:${catalog.me?.user_id ?? ''}`;
  const readExpanded = () => readCreateIssueExpanded(expandedKey);
  const [expanded, setExpanded] = useState(readExpanded);
  useEffect(() => {
    if (open) setExpanded(readCreateIssueExpanded(expandedKey));
  }, [expandedKey, open]);
  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    try {
      localStorage.setItem(expandedKey, next ? '1' : '0');
    } catch {
      // 存不了时仍允许调整当前弹窗。
    }
  };
  const [another, setAnother] = useState(false);
  /** 打开时恢复了草稿：草稿最后改动的时间（顶部提示 +「丢弃草稿」）；没恢复是 null */
  const [restoredAt, setRestoredAt] = useState<number | null>(null);
  /** 恢复的字写在另一种模式里、没自动带进当前模式：顶部提示条「有一份未提交的草稿 [恢复] [丢弃]」（草稿最后改动的时间）；没有是 null */
  const [pendingAt, setPendingAt] = useState<number | null>(null);
  /** 打开时恢复的那份草稿：切模式时用来判断要带过去的字是不是原样没改过 */
  const restoredRef = useRef<SpaceDraft | null>(null);
  /** 换一份描述（打开、丢弃草稿、继续创建）时重建编辑器 */
  const [editorKey, setEditorKey] = useState(0);
  const titleRef = useRef<HTMLInputElement | null>(null);
  /**
   * 恢复了草稿要全选标题。弹窗内容比打开晚一拍才挂上（挂上时不会再走这里的 effect），
   * 所以输入框挂上时和之后每次渲染都看一眼：里面已经是草稿标题了就选中。
   */
  const selectTitle = useRef(false);
  const trySelectTitle = (el: HTMLInputElement | null) => {
    if (selectTitle.current && el && el.value === draft.title) {
      selectTitle.current = false;
      el.select();
    }
  };
  const titleInput = (el: HTMLInputElement | null) => {
    titleRef.current = el;
    trySelectTitle(el);
  };
  useLayoutEffect(() => trySelectTitle(titleRef.current));
  /** 不带预填打开的才记草稿（子任务、看板某列这类带预填的不覆盖它） */
  const keepDraft = useRef(false);
  const manualAssignee = useRef<string | undefined>(undefined);
  const assigneePickVersion = useRef(0);
  const recordAssignee = useRecordAssigneePick();
  const [mode, setMode] = useState<CreateMode>('manual');
  // 编辑器重挂（换模式、重置）时，旧编辑器里没传完的占位跟着没了
  useEffect(() => setUploadingInline(false), [editorKey, mode]);
  // 工具栏上没勾常驻的字段收在「⋯」里：从那里点出来的字段留在工具栏（opening 是刚点的那个，挂上就打开它的选择器）
  const createFields = useCreateFields(spaceId);
  const [revealed, setRevealed] = useState<ReadonlySet<ManualCreateField>>(new Set());
  const [opening, setOpening] = useState<ManualCreateField | null>(null);
  const [prompt, setPrompt] = useState('');
  const [actor, setActor] = useState<QuickActor | null>(null);
  const recentActors = useAssigneeOptions({ allowNone: false, members: false }).filter((option) => option.recent);
  const quickActorPicked = useRef(false);
  const pickQuickActor = (picked: QuickActor) => {
    quickActorPicked.current = true;
    setActor(picked);
    setError(null);
  };
  const pickRecentActor = (key: string) => {
    const [type, id] = key.split(':');
    if (type === 'employee' || type === 'squad') pickQuickActor({ type, id });
  };
  const [source, setSource] = useState<{ preview: SourceContextPreview | null; loading: boolean; error: unknown }>({
    preview: null,
    loading: false,
    error: null,
  });
  const sourceFailure = useSourceContextFailure();
  const loadSource = () => {
    if (!anchorCommentId) return;
    setSource({ preview: null, loading: true, error: null });
    teamApi
      .get<SourceContextPreview>(`/team/v1/comments/${anchorCommentId}/sub-issue-preview`)
      .then((preview) => setSource({ preview, loading: false, error: null }))
      .catch((error) => setSource({ preview: null, loading: false, error }));
  };
  /** 两种模式的提交：从评论创建时都走 sub-issues，返回 null 表示没有建（错误已提示） */
  const postSubIssue = async (body: Record<string, unknown>) => {
    try {
      return await teamApi.post<TeamIssue & { run_id?: string }>(`/team/v1/comments/${anchorCommentId}/sub-issues`, {
        ...body,
        capture_token: source.preview?.capture_token,
      });
    } catch (e) {
      const err = decodeTeamError(e);
      if (!err.code.startsWith('source_') && err.code !== 'anchor_comment_deleted') throw e;
      if (err.code === 'source_context_changed') loadSource();
      setError(sourceFailure(e).message);
      return null;
    }
  };

  /** 能用的选择：没归档、自己能让它干活（小队看 leader） */
  const actorUsable = (a: QuickActor | null): a is QuickActor => {
    if (!a) return false;
    if (a.type === 'employee') {
      const e = catalog.employees.find((x) => x.id === a.id);
      return !!e && !e.archived_at && e.can_invoke !== false;
    }
    const s = catalog.squads.find((x) => x.id === a.id);
    return !!s && !s.archived_at && !squadBlocked(catalog.employees, s);
  };
  // 没选或选的已不可用：依次用上次成功提交的、第一位能用的数字员工
  useEffect(() => {
    if (mode !== 'agent' || actorUsable(actor)) return;
    let last: QuickActor | null = null;
    try {
      last = JSON.parse(readStored(actorKey(spaceId)) ?? 'null') as QuickActor | null;
    } catch {
      last = null;
    }
    const first = catalog.employees.find((e) => !e.archived_at && e.can_invoke !== false);
    const next = actorUsable(last) ? last : first ? ({ type: 'employee', id: first.id } as const) : null;
    if (next) setActor(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, actor, catalog.employees, catalog.squads, spaceId]);

  useEffect(() => {
    if (open) {
      quickActorPicked.current = false;
      keepDraft.current = !defaults || Object.keys(defaults).length === 0;
      const kept = keepDraft.current ? issueDrafts.get(spaceId) : undefined;
      // 没写字的草稿不恢复（也不留着）：只改过状态之类的不该带到下一次
      const restore = hasWords(kept) ? kept : undefined;
      if (keepDraft.current && !restore) issueDrafts.delete(spaceId);
      const saved = restore?.manual ?? undefined;
      // 从评论创建默认交给数字员工（照 Multica）；预填了状态（看板某列）的只能手动填；其余按上次切到的模式
      const startMode: CreateMode = anchorCommentId || (!defaults?.status && readStored(MODE_KEY) === 'agent') ? 'agent' : 'manual';
      loadSource();
      // 字都写在另一种模式里：先不带过来，顶部问一句
      const elsewhere = !!restore && !(startMode === 'agent' ? restore.prompt.trim() : manualWords(saved));
      restoredRef.current = restore ?? null;
      manualAssignee.current = restore?.pickedAssignee;
      setDraft(saved ?? initialDraft);
      setRestoredAt(restore ? restore.savedAt : null);
      setPendingAt(restore && elsewhere ? restore.savedAt : null);
      setFilesState(restore?.files ?? []);
      setError(null);
      setEditorKey((k) => k + 1);
      // 恢复了草稿就全选标题：直接打字是换掉它，不是接在后面
      selectTitle.current = !!saved?.title && !elsewhere;
      setMode(startMode);
      setRevealed(new Set());
      setOpening(null);
      setPrompt(restore?.prompt ?? '');
      const { assignee_type: a, assignee_id: aid } = saved ?? initialDraft;
      setActor((a === 'employee' || a === 'squad') && aid ? { type: a, id: aid } : null);
    }
    // defaults 只在打开时取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const updateDraft = (change: (draft: IssueDraft) => IssueDraft) =>
    setDraft((d) => {
      const next = change(d);
      if (keepDraft.current) issueDrafts.save(spaceId, { manual: next, pickedAssignee: manualAssignee.current });
      return next;
    });
  const update = (patch: Partial<IssueDraft>) => updateDraft((draft) => ({ ...draft, ...patch }));
  const set = <K extends keyof IssueDraft>(key: K, value: IssueDraft[K]) => update({ [key]: value } as Partial<IssueDraft>);
  /** 「丢弃草稿」：两种模式的一起清掉 */
  const discard = () => {
    issueDrafts.delete(spaceId);
    manualAssignee.current = undefined;
    restoredRef.current = null;
    setPrompt('');
    setFilesState([]);
    setDraft(initialDraft);
    setRestoredAt(null);
    setPendingAt(null);
    if (mode === 'manual') titleRef.current?.focus();
    setEditorKey((k) => k + 1);
  };

  const editPrompt = (md: string) => {
    setPrompt(md);
    if (keepDraft.current) issueDrafts.save(spaceId, { prompt: md });
  };

  /** 把另一种模式里写的字带进 `into` 这边（这边已有内容就不覆盖） */
  const carry = (into: CreateMode) => {
    if (into === 'agent') {
      if (!prompt.trim()) editPrompt([draft.title.trim(), draft.description.trim()].filter(Boolean).join('\n\n'));
    } else if (!draft.description.trim() && prompt.trim()) {
      update({ description: prompt });
    }
  };

  /** 提示条上的「恢复」：把另一种模式里的字带进当前模式 */
  const restorePending = () => {
    carry(mode);
    setPendingAt(null);
    setEditorKey((k) => k + 1);
  };

  // 提示条还在、却在当前模式里写起了新的：旧草稿另一种模式那边的字不要了（不然切过去又冒出来）
  const ownWords = mode === 'agent' ? !!prompt.trim() : manualWords(draft);
  useEffect(() => {
    if (pendingAt === null || !ownWords) return;
    setPendingAt(null);
    setRestoredAt(null);
    restoredRef.current = null;
    if (mode === 'agent') {
      const manual = { ...draft, title: '', description: '' };
      setDraft(manual);
      if (keepDraft.current) issueDrafts.save(spaceId, { manual });
    } else {
      setPrompt('');
      if (keepDraft.current) issueDrafts.save(spaceId, { prompt: '' });
    }
    // 只在开始写的那一下处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAt, ownWords]);

  /**
   * 两种模式互切：这次写的内容带过去（对面已有内容就不覆盖）；恢复出来、一个字没改的不带，顶部换成「有一份未提交的草稿」。
   * 手动的负责人可以带去当「由谁创建」，反过来不带。
   */
  const switchMode = (next: CreateMode) => {
    if (busy || uploading || picker.editor.current?.hasActiveUploads()) return;
    const snap = restoredRef.current;
    const untouched =
      !!snap &&
      (next === 'agent'
        ? draft.title === (snap.manual?.title ?? '') && draft.description === (snap.manual?.description ?? '')
        : prompt === snap.prompt);
    const targetWords = next === 'agent' ? !!prompt.trim() : manualWords(draft);
    const sourceWords = next === 'agent' ? manualWords(draft) : !!prompt.trim();
    if (targetWords) setPendingAt(null);
    else if (untouched && sourceWords) setPendingAt(restoredAt ?? snap?.savedAt ?? Date.now());
    else carry(next);
    if (next === 'agent' && !actor && (draft.assignee_type === 'employee' || draft.assignee_type === 'squad') && draft.assignee_id) {
      setActor({ type: draft.assignee_type, id: draft.assignee_id });
    }
    writeStored(MODE_KEY, next);
    setOpening(null);
    setError(null);
    setEditorKey((k) => k + 1);
    setMode(next);
  };

  const submitQuick = async () => {
    if (!prompt.trim() || !actorUsable(actor) || busy) return;
    if (uploading || picker.editor.current?.hasActiveUploads()) {
      setError(t('upload.blocked'));
      return;
    }
    setBusy(true);
    try {
      const ids = attachmentIds(prompt);
      const quick = {
        [actor.type === 'employee' ? 'employee_id' : 'squad_id']: actor.id,
        prompt: prompt.trim(),
        project_id: draft.project_id ?? undefined,
        priority: draft.priority !== 'none' ? draft.priority : undefined,
        due_date: draft.due_date ?? undefined,
        attachment_ids: ids.attachment_ids.length ? ids.attachment_ids : undefined,
        inline_attachment_ids: ids.inline_attachment_ids.length ? ids.inline_attachment_ids : undefined,
      };
      if (anchorCommentId) {
        if (!(await postSubIssue({ mode: 'agent', quick_create: quick }))) return;
      } else {
        await teamApi.post(`/team/v1/spaces/${spaceId}/issues/quick-create`, { ...quick, parent_issue_id: draft.parent_id ?? undefined });
      }
      if (quickActorPicked.current) {
        recordAssignee(`${actor.type}:${actor.id}`);
        quickActorPicked.current = false;
      }
      writeStored(actorKey(spaceId), JSON.stringify(actor));
      toast.success(t('quick.sent', { name: catalog.actorName(actor.type, actor.id) }), { duration: TOAST_READ_MS });
      // 带预填值打开的窗口不碰草稿：那份草稿是另一次没写完的新建
      if (keepDraft.current) issueDrafts.delete(spaceId);
      setRestoredAt(null);
      setPendingAt(null);
      if (another) {
        setPrompt('');
        setFilesState([]);
        setEditorKey((k) => k + 1);
      } else {
        onOpenChange(false);
      }
    } catch (e) {
      const err = decodeTeamError(e);
      setError(
        err.code === 'agent_unavailable'
          ? t('quick.unavailable')
          : err.code === 'invocation_not_allowed'
            ? t('assignee.noAccess')
            : err.message,
      );
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (mode === 'agent') return submitQuick();
    if (!draft.title.trim() || busy) return;
    if (uploading || picker.editor.current?.hasActiveUploads()) {
      setError(t('upload.blocked'));
      return;
    }
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        ...draft,
        title: draft.title.trim(),
        stage: draft.parent_id ? draft.stage : null,
        ...attachmentIds(draft.description),
      };
      const pickedAtSubmit = manualAssignee.current;
      const pickVersionAtSubmit = assigneePickVersion.current;
      const saved = anchorCommentId
        ? await postSubIssue({ mode: 'manual', issue: body })
        : await teamApi.post<IssueWriteResult>(`/team/v1/spaces/${spaceId}/issues`, body);
      if (!saved) return;
      const issue = showDispatchNotice(saved);
      if (pickedAtSubmit && pickedAtSubmit === `${issue.assignee_type}:${issue.assignee_id}`) {
        recordAssignee(pickedAtSubmit);
      }
      const hasNewPick = assigneePickVersion.current !== pickVersionAtSubmit;
      if (!hasNewPick) manualAssignee.current = undefined;
      refreshCreatedIssue(spaceId, issue);
      if (latestDraft.current !== draft || hasNewPick) {
        if (keepDraft.current) {
          issueDrafts.save(spaceId, { manual: latestDraft.current, pickedAssignee: manualAssignee.current });
        }
        onCreated?.(issue);
        return;
      }
      if (keepDraft.current) issueDrafts.delete(spaceId);
      setPrompt('');
      setRestoredAt(null);
      setPendingAt(null);
      if (another) {
        // 继续创建（照 Multica resetForNextIssue）：状态、父任务、阶段、负责人和打开时的预填留着，项目和其余清空
        setDraft({
          ...EMPTY,
          ...defaults,
          status: draft.status,
          parent_id: draft.parent_id,
          stage: draft.stage,
          assignee_type: latestDraft.current.assignee_type,
          assignee_id: latestDraft.current.assignee_id,
        });
        setFilesState([]);
        setEditorKey((k) => k + 1);
        titleRef.current?.focus();
      } else {
        onOpenChange(false);
      }
      onCreated?.(issue);
    } catch (e) {
      const err = decodeTeamError(e);
      // 照 Multica：同一项目、同一父任务下已有同名没结束的任务，不建第二条，提示并给「查看」
      const dup = err.code === 'active_duplicate_issue' ? (err.data as { issue?: DuplicateIssue } | undefined)?.issue : undefined;
      if (dup) {
        toast.warning(t('create.duplicate', { id: dup.identifier, title: dup.title }), {
          action: {
            label: t('create.open'),
            onClick: () => {
              onOpenChange(false);
              navigate(teamPath(spaceId, `issues/${dup.id}`));
            },
          },
        });
      } else {
        setError(err.message);
      }
    } finally {
      setBusy(false);
    }
  };

  const agent = mode === 'agent';
  const titleMissing = !agent && !draft.title.trim();
  const listed = (agent ? createFields.quick : createFields.manual) as string[];
  const holds: Record<ManualCreateField, boolean> = {
    status: draft.status !== 'todo',
    priority: draft.priority !== 'none',
    assignee: !!draft.assignee_id,
    labels: draft.label_ids.length > 0,
    project: !!draft.project_id,
    due_date: !!draft.due_date,
    start_date: !!draft.start_date,
  };
  /** 常驻、已经有值、或刚从「⋯」点出来的字段才摆在工具栏上，隐藏不会让已填的值看不见 */
  const shown = (f: ManualCreateField) => listed.includes(f) || holds[f] || revealed.has(f);
  const defaultOpen = (f: ManualCreateField) => opening === f;
  const hiddenFields = (agent ? QUICK_CREATE_FIELDS : MANUAL_CREATE_FIELDS).filter((f) => !shown(f));
  const fieldMenu = useMenuExitSelection(open ? `${spaceId}:${mode}` : null, (field: ManualCreateField) => {
    setRevealed((cur) => new Set(cur).add(field));
    setOpening(field);
  });
  const menuIcon: Record<ManualCreateField, ReactNode> = {
    status: <StatusIcon status={catalog.status(draft.status)} />,
    priority: <PriorityIcon priority="none" />,
    assignee: <CircleUser className="h-3.5 w-3.5" />,
    labels: <Tag className="h-3.5 w-3.5" />,
    project: <FolderKanban className="h-3.5 w-3.5" />,
    due_date: <CalendarDays className="h-3.5 w-3.5" />,
    start_date: <CalendarPlus className="h-3.5 w-3.5" />,
  };
  const moreFields = hiddenFields.length > 0 && (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TeamTip text={t('create.moreFields')}>
          <button
            type="button"
            aria-label={t('create.moreFields')}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </TeamTip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="z-[10001] min-w-40" onCloseAutoFocus={fieldMenu.onCloseAutoFocus}>
        {hiddenFields.map((f) => (
          <DropdownMenuItem
            key={f}
            onSelect={() => fieldMenu.queueSelection(f)}
          >
            {menuIcon[f]}
            {t(`field.${f === 'due_date' ? 'dueDate' : f === 'start_date' ? 'startDate' : f}`)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        // Esc / × 关掉时写了字的内容留成草稿：提示一声，免得以为丢了或者不知道下次会带出来
        if (!v && keepDraft.current && hasWords(issueDrafts.get(spaceId))) toast.success(t('create.draftSaved'));
        onOpenChange(v);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className={cn(
            'modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[80vh] max-w-[calc(100vw-32px)] flex-col',
            expanded ? 'w-[960px]' : 'w-[760px]',
          )}
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit();
            if (agent && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.nativeEvent.isComposing && !busy) {
              const index = ['Digit1', 'Digit2', 'Digit3'].indexOf(e.code);
              const option = recentActors[index];
              if (option) {
                e.preventDefault();
                pickRecentActor(option.value);
              }
            }
          }}
          {...drop.dropZoneProps}
        >
          {drop.isDragOver && <FileDropOverlay />}
          <DialogHeader
            title={agent ? t('quick.title') : t('create.title')}
            extra={
              <>
                {!agent && parent && <ParentFieldPicker key={parent.id} parent={parent} apply={updateDraft} disabled={busy} />}
                <TeamTip text={expanded ? t('create.collapse') : t('create.expand')}>
                  <button
                    type="button"
                    aria-label={expanded ? t('create.collapse') : t('create.expand')}
                    className={DIALOG_ICON_BUTTON}
                    onClick={toggleExpanded}
                  >
                    {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                  </button>
                </TeamTip>
              </>
            }
          />
          {pendingAt !== null ? (
            <div
              className="mx-6 mb-2 flex shrink-0 items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-hover-soft)] py-1.5 pl-3 pr-1.5 text-xs text-[var(--text-primary)]"
              role="status"
              data-testid="pending-draft"
            >
              <History className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" aria-hidden />
              <TeamTip text={formatAbsolute(new Date(pendingAt).toISOString())}>
                <span className="min-w-0 flex-1 truncate">
                  {t('create.pending', { time: formatRelative(pendingAt, Date.now(), common) })}
                </span>
              </TeamTip>
              <Button variant="secondary" size="xs" compact onClick={restorePending}>
                {t('create.restoreDraft')}
              </Button>
              <Button variant="secondary" size="xs" compact tone="quiet" onClick={discard}>
                {t('create.discard')}
              </Button>
            </div>
          ) : restoredAt !== null && (
            <div className="flex shrink-0 items-center gap-1.5 px-6 pb-1 text-xs text-[var(--text-secondary)]" role="status">
              <History className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>{t('create.restored')}</span>
              <TeamTip text={formatAbsolute(new Date(restoredAt).toISOString())}>
                <span className="text-[var(--text-tertiary)]">
                  {t('create.restoredAt', { time: formatRelative(restoredAt, Date.now(), common) })}
                </span>
              </TeamTip>
              <button
                type="button"
                className="h-6 shrink-0 rounded-full px-2 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                onClick={discard}
              >
                {t('create.discardDraft')}
              </button>
            </div>
          )}
          {agent ? (
            // 和说明行之间留 16px（标题区底下 8px + 这里 8px），贴进来的长需求不会像说明的下半句
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pb-3 pt-2">
              {/* 至少三行高、随内容长高（照 Multica：一句话时弹窗不留大块空白） */}
              <Suspense fallback={<div className={expanded ? 'min-h-[360px]' : 'min-h-[80px]'} />}>
                <CommentEditor
                  key={`agent-${editorKey}`}
                  ref={picker.editor}
                  lists
                  autoFocus
                  initial={prompt}
                  label={t('quick.placeholder')}
                  className={expanded ? 'min-h-[360px]' : 'min-h-[80px]'}
                  onChange={editPrompt}
                  onTrigger={picker.onTrigger}
                  onKeyDown={(e) => picker.onKeyDown(e)}
                  onFiles={attach}
                  onUploadFile={embedFile}
                  onUploadingChange={setUploadingInline}
                  resolveIssueRef={(ref) => resolveIssueRef(spaceId, ref)}
                />
              </Suspense>
            </div>
          ) : (
            /* 标题和描述同一个滚动区：描述长了整块一起滚，开头不会被滚出去 */
            <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-6 pb-3">
              <div className="flex items-center gap-2">
                <input
                  ref={titleInput}
                  autoFocus
                  aria-label={t('field.title')}
                  placeholder={t('create.titlePlaceholder')}
                  className="min-w-0 flex-1 bg-transparent py-1 text-lg font-medium outline-none placeholder:text-[var(--chat-input-placeholder-subtle)]"
                  value={draft.title}
                  onChange={(e) => set('title', e.target.value)}
                />
              </div>
              <Suspense fallback={<div className={expanded ? 'min-h-[320px]' : 'min-h-[120px]'} />}>
                <CommentEditor
                  key={editorKey}
                  ref={picker.editor}
                  lists
                  initial={draft.description}
                  label={t('create.descriptionPlaceholder')}
                  className={expanded ? 'min-h-[320px]' : 'min-h-[120px]'}
                  onChange={(md) => set('description', md)}
                  onTrigger={picker.onTrigger}
                  onKeyDown={(e) => picker.onKeyDown(e)}
                  onFiles={attach}
                  onUploadFile={embedFile}
                  onUploadingChange={setUploadingInline}
                  resolveIssueRef={(ref) => resolveIssueRef(spaceId, ref)}
                />
              </Suspense>
              {catalog.properties.filter((property) => !property.archived_at && Object.hasOwn(draft.properties ?? {}, property.id)).map((property) => (
                <div key={property.id} className="flex min-h-7 items-center gap-2 text-xs">
                  <TruncatedTooltip content={property.name} focusable>
                    <span className="w-28 shrink-0 truncate text-[var(--text-secondary)]">{property.name}</span>
                  </TruncatedTooltip>
                  <div className="min-w-0 flex-1">
                    <PropertyEditor property={property} value={draft.properties?.[property.id]} onChange={(value) =>
                      updateDraft((current) => ({ ...current, properties: { ...current.properties, [property.id]: value } }))} />
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="relative h-0">{picker.popup}</div>
          {anchorCommentId && <SourceContextPreviewCard {...source} onRetry={loadSource} />}
          {!agent &&
            (draft.assignee_id ? (
              <CreateRunHint spaceId={spaceId} draft={draft} />
            ) : (
              <CreateHandoffHint spaceId={spaceId} projectId={draft.project_id} status={draft.status} />
            ))}
          {agent ? (
            <>
              <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-[var(--border-default)] px-5 py-2">
                <span className="mr-1 text-xs text-muted-foreground">{t('field.creator')}</span>
                {recentActors.map((option, index) => (
                  <Button key={option.value} size="sm" variant="secondary" compact disabled={busy}
                    aria-pressed={option.value === `${actor?.type}:${actor?.id}`} aria-keyshortcuts={`Alt+${index + 1}`}
                    onClick={() => pickRecentActor(option.value)}>
                    {option.icon}<span className="max-w-28 truncate">{option.label}</span>
                    <kbd className="text-10 text-muted-foreground">{window.electronAPI?.platform === 'darwin' ? '⌥' : 'Alt+'}{index + 1}</kbd>
                  </Button>
                ))}
                <QuickActorPicker value={actor} onChange={pickQuickActor} showSelected={!recentActors.some((option) => option.value === `${actor?.type}:${actor?.id}`)} />
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1 px-5 pb-2">
                {shown('project') && <ProjectPicker value={draft.project_id} onChange={(v) => set('project_id', v)} defaultOpen={defaultOpen('project')} />}
                {shown('priority') && <PriorityPicker value={draft.priority} onChange={(v) => set('priority', v)} defaultOpen={defaultOpen('priority')} />}
                {shown('due_date') && (
                  <DateChip label={t('field.dueDate')} value={draft.due_date} onChange={(v) => set('due_date', v)} defaultOpen={defaultOpen('due_date')} />
                )}
                {draft.parent_id && (
                  <span className="flex max-w-full items-center gap-1 rounded-md bg-[var(--surface-hover-soft)] px-2 py-1 text-xs text-[var(--text-secondary)]" title={parent?.title}>
                    <GitBranch className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('field.parent')}</span>
                    {parent && <span className="min-w-0 truncate">{parent.identifier}</span>}
                  </span>
                )}
                {moreFields}
              </div>
            </>
          ) : (
            <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-[var(--border-default)] px-5 py-2">
              {shown('status') && (
                <StatusPicker value={draft.status} projectId={draft.project_id} onChange={(v) => set('status', v)} defaultOpen={defaultOpen('status')} />
              )}
              {shown('priority') && <PriorityPicker value={draft.priority} onChange={(v) => set('priority', v)} defaultOpen={defaultOpen('priority')} />}
              {shown('assignee') && (
                <AssigneePicker
                  type={draft.assignee_type}
                  id={draft.assignee_id}
                  trackPick={false}
                  onChange={(type, id) => {
                    if (type === draft.assignee_type && id === draft.assignee_id) return;
                    assigneePickVersion.current += 1;
                    manualAssignee.current = type && id ? `${type}:${id}` : undefined;
                    update({ assignee_type: type, assignee_id: id });
                  }}
                  defaultOpen={defaultOpen('assignee')}
                />
              )}
              {shown('project') && <ProjectPicker value={draft.project_id} onChange={(v) => set('project_id', v)} defaultOpen={defaultOpen('project')} />}
              {/* 从评论创建时父任务固定是来源任务 */}
              {!anchorCommentId && (
                <ParentPicker spaceId={spaceId} value={draft.parent_id} onChange={(v) => set('parent_id', v)} enabled={open} />
              )}
              {draft.parent_id && <StageField commitOn="change" value={draft.stage} onChange={(v) => set('stage', v)} />}
              {shown('labels') && <LabelPicker value={draft.label_ids} onChange={(v) => set('label_ids', v)} defaultOpen={defaultOpen('labels')} />}
              {shown('start_date') && (
                <DateChip start label={t('field.startDate')} value={draft.start_date} onChange={(v) => set('start_date', v)} defaultOpen={defaultOpen('start_date')} />
              )}
              {shown('due_date') && (
                <DateChip label={t('field.dueDate')} value={draft.due_date} onChange={(v) => set('due_date', v)} defaultOpen={defaultOpen('due_date')} />
              )}
              {moreFields}
            </div>
          )}
          <div className="flex shrink-0 items-center gap-2 px-5 pb-4 pt-2">
            <FileUploadButton onSelect={attach} />
            <AttachmentTray
              files={files.filter((f) => !f.embedded)}
              pending={tray.pending}
              onRemove={(id) => setFiles((cur) => cur.filter((f) => f.id !== id))}
            />
            <span className="flex-1" />
            {uploading && <span className="text-xs text-[var(--text-tertiary)]">{t('upload.blocked')}</span>}
            {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
            <TeamTip text={agent ? t('quick.toManualHint') : t('quick.toAgentHint')}>
              <button
                type="button"
                disabled={busy || uploading}
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                onClick={() => switchMode(agent ? 'manual' : 'agent')}
              >
                <ArrowLeftRight className="h-3.5 w-3.5" />
                {agent ? t('quick.toManual') : t('quick.toAgent')}
              </button>
            </TeamTip>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
              <Switch checked={another} onCheckedChange={setAnother} aria-label={t('create.another')} />
              {t('create.another')}
            </label>
            <TeamTip text={titleMissing ? t('create.titleRequired') : null}>
              <Button
                variant="cta"
                size="md"
                aria-label={agent ? t('quick.submit') : t('create.submit')}
                // 缺标题时用 aria-disabled：按钮仍可悬停出提示，点一下把焦点送回标题框（照 Multica）；submit() 自己也会判空
                aria-disabled={titleMissing || undefined}
                disabled={uploading || (!!anchorCommentId && !source.preview) || (agent && (!prompt.trim() || !actorUsable(actor)))}
                className={cn(titleMissing && 'cursor-not-allowed opacity-60')}
                loading={busy}
                onClick={() => (titleMissing ? titleRef.current?.focus() : void submit())}
              >
                <span>{agent ? t('quick.submit') : t('create.submit')}</span>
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
