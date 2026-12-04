/**
 * 对话输入框：外观照 Solo 会话的 composer（ChatInput）——实底卡片、1px 边框、12px 圆角、聚焦描边，
 * 底栏左边「+」（附件、项目上下文，照 Multica chat-add-menu），紧跟着员工按钮（照 Multica AgentDropdown：无边框的头像 + 名字 + ▾，
 * 悬停才有底色，不写引擎；名字最宽 160px、悬停看全名）：新对话里换员工，已有对话里换员工由调用方开一段新对话；
 * 挂了项目 / 带着任务引用时再往右显示 chip（任务 chip 只放状态图标 + 编号，标题在悬停提示里）；
 * 最右边是同一个圆形发送钮（SendButton），运行中且输入框空着时原位变停止。
 * 输入框是富文本编辑器（CommentEditor，照 Multica chat-input 的 ContentEditor）：`@` 选人 / 员工 / 小队 / 项目 / 任务，`/` 选这个员工启用着的技能，
 * 发送键跟随应用设置，Shift+Enter 换行。
 * 文件可以拖到框上或直接粘贴（粘贴 / 拖进编辑器的也一样），都进输入框上方的待发条（缩略图，照 Solo 输入框），不嵌进正文；粘贴超过 4000 字的纯文本变成 pasted-text.txt 附件（照 Multica chat-input 的 pasteAsFileThreshold），
 * 上传失败时这段字放回输入框。
 * 空输入框里可以显示一句预测的下一句话（灰字 + 右侧「Tab」徽标，照 Solo 的输入框推荐）：按 Tab 或点徽标填进输入框，不自动发送。
 * 不能发送时（归档、没权限…）原因写在输入框占位里，能解开的（取消归档）按钮放在右下角发送钮的位置。
 * Solo 的 ChatInput 和本机会话逻辑绑得太深，这里复用它的 token、class 和 SendButton，不复用整个组件。
 */
import {
  ChevronDown,
  ChevronRight,
  FolderKanban,
  ListTodo,
  Paperclip,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';

import { SendButton } from '@/components/new-chat/SendButton';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { getComposerSendShortcutPreference, resolveComposerEnterIntent } from '@/hooks/useComposerSendShortcutPreference';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { decodeTeamError } from '../api';
import { CommentEditor, EDITOR_DEBOUNCE_MS, type CommentEditorHandle } from '../comments/CommentEditor';
import { ActorFace } from '../avatar/ActorAvatar';
import { ENGINE_LABEL, type TeamEmployee } from '../employees/types';
import {
  AttachmentPreviewLayer,
  FileDropOverlay,
  PASTE_AS_FILE_THRESHOLD,
  pastedTextFile,
  uploadFiles,
  useFileDropZone,
  type UploadedBlob,
} from '../issues/attachments';
import { useImageThumb } from '../issues/attachmentMedia';
import { ImageThumb } from '../issues/attachmentThumb';
import { useIssueCatalog } from '../issues/catalog';
import { isThumbnailable, type PreviewFile } from '../issues/previewKind';
import { StatusIcon } from '../issues/icons';
import { isImeComposing } from '../issues/detail/mentionOptions';
import { useMentionPicker } from '../issues/detail/useMentionPicker';
import { OptionsPicker } from '../issues/pickers';
import type { ChatProject, IssueRef } from './model';
import { useSkillSlash } from './useSkillSlash';

/** 底栏的胶囊按钮：静息无框，悬停浮出外框（同 Solo composer 的「+」和模型选择） */
const PILL =
  'flex h-[30px] shrink-0 items-center rounded-full border border-transparent bg-transparent text-[var(--composer-pill-icon,#3C3F43)] transition-colors dark:text-[var(--composer-pill-icon,#D9D9D9)] hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg,#FCFCFC)] dark:hover:bg-[var(--composer-pill-bg,#393838)] disabled:cursor-not-allowed disabled:opacity-50';
const MENU_ROW = 'flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-[var(--surface-hover)] disabled:opacity-50';
/** 「+」旁的项目 / 任务引用 chip */
const CHIP =
  'flex h-[26px] min-w-0 max-w-[200px] items-center gap-1 rounded-full border border-[var(--chat-input-chip-border)] bg-[var(--chat-input-chip-bg)] pl-2 pr-1 text-12 text-[var(--chat-input-chip-text)]';
/** 员工按钮（照 Multica AgentDropdown 的触发器）：静息无框无底，悬停 / 展开时加底色 */
const EMPLOYEE_PILL =
  'flex h-[30px] min-w-0 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-13 transition-colors hover:bg-[var(--surface-hover)] aria-expanded:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50';
/** 占位符里的名字太长就截断（不加省略号，句尾已经有一个），占位符保持一行 */
const NAME_MAX = 16;

/** 待发条上的一个附件：图片显示缩略图（点开看大图），其余是文件名胶囊；都能移除 */
function ComposerAttachment({ blob, onRemove }: { blob: UploadedBlob; onRemove: () => void }) {
  const { t } = useTranslation('teamChat');
  const file: PreviewFile = { blob_id: blob.id, filename: blob.filename, content_type: blob.content_type, size_bytes: blob.size_bytes };
  const image = isThumbnailable(file);
  const { ref, thumb } = useImageThumb(blob.id, blob.content_type, image);
  const [open, setOpen] = useState(false);
  const remove = (
    <button
      type="button"
      aria-label={t('input.removeAttachment', { name: blob.filename })}
      className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
      onClick={onRemove}
    >
      <X size={11} />
    </button>
  );
  if (image && thumb.state !== 'failed')
    return (
      <span className="relative inline-flex" data-chat-attachment-thumb={blob.filename}>
        <ImageThumb file={file} thumb={thumb} innerRef={ref} variant="chip" onOpen={() => setOpen(true)} />
        <span className="absolute -right-1 -top-1 flex rounded-full border border-[var(--chat-input-chip-border)] bg-[var(--chat-input-chip-bg)] text-[var(--chat-input-chip-text)]">{remove}</span>
        {open && <AttachmentPreviewLayer file={file} onClose={() => setOpen(false)} />}
      </span>
    );
  return (
    <span className="inline-flex max-w-[240px] items-center gap-1 rounded-full border border-[var(--chat-input-chip-border)] bg-[var(--chat-input-chip-bg)] py-0.5 pl-2 pr-1 text-12 text-[var(--chat-input-chip-text)]">
      <Paperclip size={12} className="shrink-0 text-[var(--chat-input-chip-icon)]" />
      <span className="min-w-0 truncate" title={blob.filename}>
        {blob.filename}
      </span>
      {remove}
    </span>
  );
}

export type ComposerInsert = { markdown: string; at: 'cursor' | 'end' } | { files: File[] };
export interface ChatComposerHandle {
  prepareSend: () => boolean;
}

export function ChatComposer({
  ref,
  spaceId,
  value,
  onChange,
  prediction,
  onRegeneratePrediction,
  attachments,
  onAttachments,
  name,
  employeeId,
  employees,
  onPickEmployee,
  issueRef,
  onRemoveIssueRef,
  menuSide = 'top',
  tall = false,
  disabled,
  disabledText,
  action,
  running,
  canSupplement,
  sending,
  error,
  projects,
  projectId,
  onProject,
  onSend,
  annotationHeader,
  hasAnnotations,
  onStop,
  autoFocus,
  focusRequest = 0,
  insertRequest,
}: {
  ref?: Ref<ChatComposerHandle>;
  spaceId: string;
  value: string;
  onChange: (v: string) => void;
  /** 预测的下一句话；输入框空着、能发送时显示成灰字 */
  prediction?: string | null;
  /** 换一句预测（灰字旁的刷新按钮）；不给就不显示 */
  onRegeneratePrediction?: () => void;
  attachments: UploadedBlob[];
  onAttachments: (v: UploadedBlob[]) => void;
  name: string;
  employeeId?: string;
  /** 员工按钮下拉里能换的数字员工 */
  employees: TeamEmployee[];
  onPickEmployee: (employeeId: string) => void;
  /** 第一条消息带上的任务引用 */
  issueRef?: IssueRef | null;
  onRemoveIssueRef?: () => void;
  /** 「+」菜单往哪边弹：新对话页输入框上面有员工说明，往下弹不盖住它 */
  menuSide?: 'top' | 'bottom';
  /** 新对话页：和 Solo 新会话页一样高 */
  tall?: boolean;
  /** 归档、没权限等：整框只读 */
  disabled: boolean;
  /** 只读时占位里写的原因 */
  disabledText?: string;
  /** 只读时替换发送钮的按钮（如「取消归档」） */
  action?: ReactNode;
  /** 有一轮正在跑 */
  running: boolean;
  canSupplement?: boolean;
  sending: boolean;
  error: string | null;
  projects: ChatProject[];
  projectId: string | null;
  onProject: (projectId: string | null) => void;
  onSend: () => void;
  annotationHeader?: React.ReactNode;
  hasAnnotations?: boolean;
  onStop: () => void;
  autoFocus?: boolean;
  /** 每加一次就聚焦输入框并把光标放到末尾（点开场建议填好内容后用，照 Multica requestInputFocus） */
  focusRequest?: number;
  /** 消息流里「添加到当前对话」：每换一个对象就往输入框里放一次（Markdown 插进正文；文件和回形针一样挂成附件） */
  insertRequest?: ComposerInsert | null;
}) {
  const { t } = useTranslation('teamChat');
  const catalog = useIssueCatalog();
  const fileInput = useRef<HTMLInputElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // 在传的批数，不是开关：先粘贴 A 再拖入 B，A 先传完时不能把「上传中」整个关掉、放 B 没传完就发送
  const [uploadsInFlight, setUploadsInFlight] = useState(0);
  const uploading = uploadsInFlight > 0;
  const [uploadError, setUploadError] = useState<string | null>(null);
  const picker = useMentionPicker({ spaceId, placement: menuSide === 'bottom' ? 'below' : 'above' });
  const editor = picker.editor;
  useImperativeHandle(ref, () => ({
    prepareSend() {
      if (uploading) setUploadError(t('input.sendWaitUpload'));
      if (disabled || uploading || sending) return false;
      editor.current?.flush();
      return true;
    },
  }), [disabled, editor, sending, t, uploading]);
  const slash = useSkillSlash({
    editor,
    skills: employees.find((e) => e.id === employeeId)?.skills ?? [],
    placement: menuSide === 'bottom' ? 'below' : 'above',
  });
  // 编辑器自己管内容（非受控）：外部改了 value（发送后清空、填入预测 / 开场建议 / 退回的消息、换对话）时灌进去；编辑器自己吐出来的不回灌
  const emitted = useRef(value);
  useEffect(() => {
    if (value === emitted.current) return;
    emitted.current = value;
    editor.current?.setContent(value);
  }, [value, editor]);
  useEffect(() => {
    if (focusRequest) editor.current?.focus();
  }, [focusRequest, editor]);

  useEffect(() => {
    if (!insertRequest) return;
    if ('files' in insertRequest) void pickFiles(insertRequest.files).then(() => editor.current?.focus());
    else editor.current?.insertMarkdown(insertRequest.markdown, insertRequest.at);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insertRequest]);

  const project = projects.find((p) => p.id === projectId);
  const shortName = name.slice(0, NAME_MAX);
  // 正文或附件有一个就能发（照 Solo ChatInput 的 hasComposerPayload）。长粘贴折成
  // pasted-text.txt 后正文是空的，靠附件这一半才算有内容。
  const empty = !value.trim() && attachments.length === 0 && !hasAnnotations;
  // 运行中输入框空着显示停止，输入非空可以继续发送。
  const stopMode = running && empty;
  const steerCurrent = canSupplement && attachments.length === 0 && !value.includes('](slash://skill/');
  // 发送钮禁用时说明原因：只读（归档、没权限）用占位那句，附件上传中等传完；空输入是常态的灰，不说
  const sendBlockedReason = stopMode || sending ? undefined : disabled ? (disabledText ?? t('input.disabled')) : uploading ? t('input.sendWaitUpload') : undefined;
  const shownPrediction = prediction && !value && !disabled && !hasAnnotations ? prediction : null;
  const acceptPrediction = () => {
    if (!shownPrediction) return;
    onChange(shownPrediction);
    editor.current?.focus();
  };
  const tabLabel = t('newChat.chatInput.recommendationShortcut', { ns: 'common' });
  const shownError = error ?? uploadError;

  // 上传期间输入框、附件可能又变了，传完以最新的为准
  const latest = useRef({ value, attachments });
  latest.current = { value, attachments };
  const pickFiles = async (files: File[]): Promise<boolean> => {
    if (!files.length) return false;
    setUploadsInFlight((n) => n + 1);
    try {
      let failed: string | null = null;
      const blobs = await uploadFiles(spaceId, files, (_file, e) => {
        failed = decodeTeamError(e).message;
      });
      // 成功的先挂上，失败的单独提示，不连带丢掉已传好的
      if (blobs.length) onAttachments([...latest.current.attachments, ...blobs]);
      setUploadError(failed);
      return failed === null;
    } catch (e) {
      setUploadError(decodeTeamError(e).message);
      return false;
    } finally {
      setUploadsInFlight((n) => n - 1);
    }
  };
  /** 超长纯文本变成 pasted-text.txt 附件；返回 true 表示接管了这次粘贴 */
  const pasteText = (text: string): boolean => {
    if (text.length <= PASTE_AS_FILE_THRESHOLD) return false;
    void pickFiles([pastedTextFile(text)]).then((ok) => {
      // 这段字别处没有副本，传不上去就放回输入框（照 Multica pastedTextSource）
      if (!ok) editor.current?.insertText(text);
    });
    return true;
  };
  const onKeyDown = (e: KeyboardEvent): boolean => {
    // 输入法正在组词：回车上屏拼音、方向键选字，都是输入法的
    if (isImeComposing(e)) return false;
    if (picker.onKeyDown(e) || slash.onKeyDown(e)) return true;
    if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && shownPrediction) {
      acceptPrediction();
      return true;
    }
    // 在列表 / 代码块 / 引用 / 表格里，回车是编辑器的续项和换行；这时只有 Ctrl/Cmd+Enter 发送
    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && editor.current?.inBlock()) return false;
    // 发送键跟随「应用设置」的发送快捷键（Enter 或 Ctrl/Cmd+Enter），和 Solo 输入框一致
    const intent = resolveComposerEnterIntent(e, getComposerSendShortcutPreference(), {
      turnRunning: false,
      platform: window.electronAPI?.platform,
    });
    if (intent !== 'queue' && intent !== 'steer' && intent !== 'ignore') return false;
    if (intent !== 'ignore' && !empty && !uploading && !sending) onSend();
    return true;
  };
  const drop = useFileDropZone((files) => void pickFiles(files), !disabled);

  return (
    <div
      className={cn(
        'relative flex w-full flex-col rounded-[12px] border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] px-[11px] pb-[6px] pt-[11px] transition-colors focus-within:border-[var(--chat-input-border-focus)]',
        tall ? 'min-h-[140px]' : 'min-h-[86px]',
      )}
      data-chat-composer
      {...drop.dropZoneProps}
    >
      {drop.isDragOver && <FileDropOverlay />}
      {annotationHeader}
      {running && !empty && !disabled && !uploading && canSupplement !== undefined && (
        <p role="status" className="mb-2 text-12 text-[var(--text-secondary)]">
          {t(steerCurrent ? 'input.sendCurrentRun' : 'input.sendAfterRun')}
        </p>
      )}
      {attachments.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {attachments.map((b) => (
            <ComposerAttachment key={b.id} blob={b} onRemove={() => onAttachments(attachments.filter((x) => x.id !== b.id))} />
          ))}
        </div>
      )}
      <div className="relative flex w-full flex-1 flex-col">
        <CommentEditor
          ref={editor}
          lists
          debounceMs={EDITOR_DEBOUNCE_MS}
          initial={value}
          label={t('input.label')}
          placeholder={shownPrediction ? '' : disabled ? (disabledText ?? t('input.disabled')) : t('input.placeholder', { name: shortName })}
          disabled={disabled}
          autoFocus={autoFocus}
          className="max-h-[240px] min-h-[22px] overflow-y-auto py-0 text-15 leading-[1.467] text-[var(--chat-input-text)]"
          onChange={(md) => {
            emitted.current = md;
            onChange(md);
          }}
          onTrigger={(next) => {
            picker.onTrigger(next);
            slash.onTrigger(next);
          }}
          onKeyDown={onKeyDown}
          onFiles={(files) => void pickFiles(files)}
          onPasteText={pasteText}
        />
        {picker.popup}
        {slash.popup}
        {shownPrediction && (
          <div
            className="pointer-events-none absolute left-0 top-0 inline-flex max-w-full min-w-0 items-center py-[3px] text-15 leading-[1.467] font-normal text-[var(--chat-input-placeholder-subtle)]"
            data-chat-prediction
          >
            <span className="min-w-0 truncate" aria-hidden="true">
              {shownPrediction}
            </span>
            <button
              type="button"
              aria-label={`${tabLabel}: ${shownPrediction}`}
              className="pointer-events-auto ml-1 inline-flex h-4 min-w-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-current bg-transparent px-0.5 text-11 font-normal leading-none text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              onMouseDown={(e) => e.preventDefault()}
              onClick={acceptPrediction}
            >
              {tabLabel}
            </button>
            {onRegeneratePrediction && (
              <button
                type="button"
                aria-label={t('input.regeneratePrediction')}
                title={t('input.regeneratePrediction')}
                className="pointer-events-auto ml-1 inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] bg-transparent text-inherit hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onRegeneratePrediction}
              >
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>
      <div className="mt-[2px] flex min-w-0 select-none items-center gap-1">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            void pickFiles(files);
          }}
        />
        <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <TeamTip text={t('input.add')}>
              <button
                type="button"
                disabled={disabled}
                aria-label={t('input.add')}
                className={cn(PILL, 'w-[30px] justify-center', menuOpen && 'border-[var(--border-default)] bg-[var(--composer-pill-bg,#FCFCFC)] dark:bg-[var(--composer-pill-bg,#393838)]')}
              >
                <Plus size={14} />
              </button>
            </TeamTip>
          </DropdownMenuTrigger>
          <DropdownMenuContent loop side={menuSide} align="start" className="z-[10001] w-56 p-1">
            <DropdownMenuItem
              className={MENU_ROW}
              disabled={uploading}
              onSelect={() => {
                setMenuOpen(false);
                fileInput.current?.click();
              }}
            >
              <Paperclip size={14} className="shrink-0 text-[var(--text-secondary)]" />
              <span className="min-w-0 flex-1 truncate">{uploading ? t('input.uploading') : t('input.attach')}</span>
            </DropdownMenuItem>
            <OptionsPicker
              ariaLabel={t('project.label')}
              submenu
              wrapLabels
              options={[{ value: 'none', label: t('project.none') }, ...projects.map((p) => ({ value: p.id, label: p.title }))]}
              selected={[projectId ?? 'none']}
              onSelect={(v) => {
                setMenuOpen(false);
                onProject(v === 'none' ? null : v);
              }}
              trigger={
                <button type="button" aria-label={t('project.label')} className={MENU_ROW}>
                  <FolderKanban size={14} className="shrink-0 text-[var(--text-secondary)]" />
                  <span className="min-w-0 flex-1 truncate">{t('project.label')}</span>
                  <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" />
                </button>
              }
            />
          </DropdownMenuContent>
        </DropdownMenu>
        {name && <EmployeePill {...{ name, employeeId, employees, onPickEmployee }} />}
        {issueRef && (
          // 只放状态图标 + 编号（窄了也不会只剩「UX-16 示…」），完整标题在悬停提示里
          <span className={cn(CHIP, 'shrink-0')} data-chat-issue-ref={issueRef.id} title={`${issueRef.identifier} ${issueRef.title}`}>
            {issueRef.status || issueRef.status_category ? (
              <StatusIcon status={catalog.status(issueRef.status ?? '')} category={issueRef.status_category} className="h-3 w-3" />
            ) : (
              <ListTodo size={12} className="shrink-0 text-[var(--chat-input-chip-icon)]" />
            )}
            <span className="shrink-0">{issueRef.identifier}</span>
            {onRemoveIssueRef && (
              <TeamTip text={t('input.removeIssueRef')}>
                <button
                  type="button"
                  aria-label={t('input.removeIssueRef')}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
                  onClick={onRemoveIssueRef}
                >
                  <X size={11} />
                </button>
              </TeamTip>
            )}
          </span>
        )}
        {project && (
          <span
            className={CHIP}
            data-chat-project={project.id}
            title={`${t('project.label')}：${project.title}`}
          >
            <FolderKanban size={12} className="shrink-0 text-[var(--chat-input-chip-icon)]" />
            <span className="min-w-0 truncate">{project.title}</span>
            {!disabled && (
              <TeamTip text={t('input.removeProject')}>
                <button
                  type="button"
                  aria-label={t('input.removeProject')}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
                  onClick={() => onProject(null)}
                >
                  <X size={11} />
                </button>
              </TeamTip>
            )}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate px-1 text-12 text-[var(--error-fg)]" title={shownError ?? undefined}>
          {shownError}
        </span>
        {disabled && action ? (
          action
        ) : (
          // SendButton 不转发悬停事件，外包一层 span 当提示的触发点
          <TeamTip text={null} disabledReason={sendBlockedReason}>
            <span className="flex shrink-0">
              <SendButton
                isStreaming={stopMode}
                ariaLabel={stopMode ? t('input.stop') : t('input.send')}
                disabled={stopMode ? false : empty || sending || uploading || disabled}
                onClick={
                  stopMode
                    ? onStop
                    : () => {
                        // 停笔不到 100ms 就点发送：先把编辑器里还没回调的内容补发进草稿，发出去的是最新内容
                        editor.current?.flush();
                        onSend();
                      }
                }
              />
            </span>
          </TeamTip>
        )}
      </div>
    </div>
  );
}

function EmployeePill({
  name,
  employeeId,
  employees,
  onPickEmployee,
}: {
  name: string;
  employeeId?: string;
  employees: TeamEmployee[];
  onPickEmployee: (employeeId: string) => void;
}) {
  const { t } = useTranslation('teamChat');
  return (
    <OptionsPicker
      ariaLabel={t('input.switchEmployee')}
      align="start"
      width="w-72"
      options={employees.map((e) => ({
        value: e.id,
        label: e.name,
        icon: <ActorFace type="employee" id={e.id} name={e.name} size="sm" />,
        trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{ENGINE_LABEL[e.engine]}</span>,
      }))}
      selected={employeeId ? [employeeId] : []}
      onSelect={onPickEmployee}
      trigger={
        <TeamTip text={t('input.switchEmployee')}>
          <button type="button" className={EMPLOYEE_PILL} data-chat-employee-pill>
            <ActorFace type="employee" id={employeeId} name={name} size="sm" />
            <span className="min-w-0 max-w-[160px] truncate font-medium text-[var(--text-primary)]" title={name} data-chat-identity>
              {name}
            </span>
            <ChevronDown size={12} className="shrink-0 text-[var(--model-trigger-meta)]" />
          </button>
        </TeamTip>
      }
    />
  );
}
