/**
 * 任务详情的描述块（照 Multica issue-detail 描述区）：
 * - 描述就是一个常驻的所见即所得编辑器（和新建任务、评论同一个，见 CommentEditor lists）：点哪里光标就落在哪里，没有「编辑」「完成」；
 *   停笔 1.5 秒自动保存（Multica ContentEditor debounceMs），离开页面、关窗前补存（flushPendingOnUnmount）
 * - 你改的期间别人也改了描述：不覆盖、不丢你的版本，出「服务端版本 / 我的版本」对比二选一（RevisionConflict）；
 *   没改过时别人（员工、别的成员）改了描述，编辑器直接换成新内容
 * - 打 `@` 选成员 / 数字员工 / 小队 / 项目 / 任务，打完任务编号（如 ABC-12）再敲空格自动变任务提及（和评论一样）
 * - 粘贴 / 拖进编辑器的图片当场在光标处放一个上传占位，传完原位换成图片（`![名字](attachment://<blob_id>)`），同时挂成任务附件并标成「从正文嵌入」；
 *   嵌入的附件不进下面的附件卡片行（正文里把图删了也不冒出来，记录留着，撤销能恢复）
 * - 描述附件卡片：非嵌入的附件（回形针选的、拖到描述区外圈的、粘贴 / 拖进编辑器的非图片文件，员工用工具传的），上传者或 owner / admin 可删，点开应用内预览
 * - 下方一行：任务本身的表情回应、加表情、加附件（Multica ReactionBar + FileUploadButton）；回形针选的文件传的期间在它右边转圈，
 *   传完直接挂成任务附件（非嵌入），出现在上面的附件卡片里
 */
import { SmilePlus } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { decodeTeamError, teamApi } from '../../api';
import { TeamTip } from '../../components/TeamTip';
import { AnnotatableDescription } from '../../comments/AnnotatableDescription';
import { AttachmentCards, AttachmentTray, FileDropOverlay, FileUploadButton, uploadFiles, useAttachmentRemoval, useFileDropZone, useTrayUploads } from '../attachments';
import { useIssueCatalog } from '../catalog';
import { unreferencedAttachments } from '../markdownMedia';
import type { TeamIssue } from '../types';
import { EmojiPicker, Reactions } from './Reactions';
import { createSubIssue, resolveIssueRef } from './CommentComposer';
import { RevisionConflictCompare, saveTextField } from './RevisionConflict';
import { useMentionPicker } from './useMentionPicker';

const CommentEditor = lazy(() => import('../../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

/** 停笔多久自动保存（照 Multica 描述编辑器 debounceMs） */
export const DESCRIPTION_AUTOSAVE_MS = 1500;

export function IssueDescription({
  issue,
  onIssue,
  onReload,
  onError,
}: {
  issue: TeamIssue;
  /** 服务端返回的最新任务（保存成功或冲突时取到的） */
  onIssue: (next: TeamIssue) => void;
  /** 附件 / 表情变了，重取任务 */
  onReload: () => void;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const meId = catalog.me?.user_id;
  const [draft, setDraft] = useState(issue.description ?? '');
  const [conflict, setConflict] = useState(false);
  /** 换成服务端版本时重挂编辑器（它只认初始内容） */
  const [editorKey, setEditorKey] = useState(0);
  // @ 弹层（成员、数字员工、小队、项目、任务）；弹层在编辑器下方，描述在页面上部
  const picker = useMentionPicker({ spaceId: issue.space_id, issueId: issue.id, placement: 'below' });
  const editor = picker.editor;
  const prefix = issue.identifier.split('-')[0] ?? '';
  const removal = useAttachmentRemoval(onReload, onError);

  const latest = useRef(issue);
  latest.current = issue;
  /**
   * base：开始改（或上次存成）时服务端的描述；dirty：还没存的本地版本；chain：保存排队，一次一个（照 Multica queueDescriptionSave）。
   * 回调都放 ref 里，卸载时补存用的是最后一次的值。
   */
  const s = useRef({
    base: issue.description ?? '',
    dirty: null as string | null,
    conflict: false,
    chain: Promise.resolve(true),
  });
  const cb = useRef({ onIssue, onError });
  cb.current = { onIssue, onError };

  /** 存掉还没存的本地版本；返回是否已经没有待存的（冲突、出错时为 false） */
  const flush = () => {
    const st = s.current;
    st.chain = st.chain.then(async () => {
      const value = st.dirty;
      if (value === null) return true;
      if (st.conflict) return false;
      try {
        const r = await saveTextField(latest.current, 'description', value, st.base);
        latest.current = r.issue;
        cb.current.onIssue(r.issue);
        if (r.conflict) {
          st.conflict = true;
          setConflict(true);
          return false;
        }
        st.base = r.issue.description ?? '';
        if (st.base !== value) editor.current?.flush();
        if (st.dirty === value) st.dirty = null;
        if (st.dirty === null && st.base !== value) {
          setDraft(st.base);
          setEditorKey((key) => key + 1);
        }
        cb.current.onError(null);
        return st.dirty === null;
      } catch (e) {
        cb.current.onError(decodeTeamError(e).message);
        return false;
      }
    });
    return st.chain;
  };

  // 离开页面（切任务、切页面）和关窗前补存
  useEffect(() => {
    const onHide = () => {
      editor.current?.flush();
      void flush();
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      void flush();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 没有未存的本地改动时，别人（员工、别的成员）改了描述：编辑器换成新内容；有未存改动的走保存时的冲突对比
  const serverDescription = issue.description ?? '';
  useEffect(() => {
    const st = s.current;
    // 编辑器里停笔不足 1.5 秒、还没回调的改动也算未存改动：先补发，免得被服务端版本盖掉
    editor.current?.flush();
    if (st.dirty !== null || st.conflict || serverDescription === st.base) return;
    st.base = serverDescription;
    setDraft(serverDescription);
    setEditorKey((k) => k + 1);
  }, [serverDescription]);

  const onChange = (md: string) => {
    const st = s.current;
    setDraft(md);
    st.dirty = md;
    // 编辑器已按 DESCRIPTION_AUTOSAVE_MS 停笔防抖（卸载时补发），这里直接存
    void flush();
  };
  const adoptServer = () => {
    const st = s.current;
    const server = latest.current.description ?? '';
    st.base = server;
    st.dirty = null;
    st.conflict = false;
    setConflict(false);
    setDraft(server);
    setEditorKey((k) => k + 1);
  };
  const keepLocal = () => {
    const st = s.current;
    st.base = latest.current.description ?? '';
    st.dirty = draft;
    st.conflict = false;
    setConflict(false);
    void flush();
  };

  const react = async (emoji: string, mine: boolean) => {
    try {
      await (mine
        ? teamApi.del(`/team/v1/issues/${issue.id}/reactions`, { emoji })
        : teamApi.post(`/team/v1/issues/${issue.id}/reactions`, { emoji }));
      onError(null);
      onReload();
    } catch (e) {
      onError(decodeTeamError(e).message);
    }
  };
  const tray = useTrayUploads(issue.space_id);
  /** 回形针选的、拖到描述外圈的、粘贴 / 拖进编辑器的非图片文件：传上去直接挂成任务附件（非嵌入），列在附件卡片里 */
  const attach = (files: File[]) =>
    tray.add(files, async (blobs) => {
      // 不带 expected_revision，正在改的描述按内容判冲突，不受它影响
      onIssue(await teamApi.patch<TeamIssue>(`/team/v1/issues/${issue.id}`, { attachment_ids: blobs.map((b) => b.id) }));
      onError(null);
    });
  /**
   * 粘贴 / 拖进编辑器的单张图片：传上去、挂成任务附件并标成「从正文嵌入」（inline_attachment_ids），编辑器把占位原位换成图片。
   * 嵌入的附件永远不进下面的附件列表；正文里把图删了附件记录也留着，撤销能把图恢复出来。
   */
  const embedFile = async (file: File) => {
    try {
      const [blob] = await uploadFiles(issue.space_id, [file]);
      // 不带 expected_revision，正在改的描述按内容判冲突，不受它影响
      onIssue(await teamApi.patch<TeamIssue>(`/team/v1/issues/${issue.id}`, { inline_attachment_ids: [blob.id] }));
      onError(null);
      return blob;
    } catch (e) {
      throw new Error(decodeTeamError(e).message);
    }
  };

  const drop = useFileDropZone(attach);

  const reactions = issue.reactions ?? [];
  // 正文已经显示的图片不重复列，普通链接仍保留原附件卡片。
  const cards = useMemo(
    () => unreferencedAttachments(draft, issue.attachments ?? [], { keepLinked: true }),
    [issue.attachments, draft],
  );
  return (
    <div className="relative mt-3 rounded-md" {...drop.dropZoneProps}>
      {drop.isDragOver && <FileDropOverlay />}
      <div className="flex flex-col gap-1">
        <AnnotatableDescription issue={issue}>
          <div className="relative rounded-md border border-transparent hover:bg-[var(--surface-hover-soft)] focus-within:border-[var(--border-default)] focus-within:bg-transparent">
            <Suspense fallback={<div className="min-h-[72px]" />}>
              <CommentEditor
                key={editorKey}
                ref={editor}
                lists
                initial={draft}
                label={t('create.descriptionPlaceholder')}
                className="min-h-[72px] p-1"
                debounceMs={DESCRIPTION_AUTOSAVE_MS}
                onChange={onChange}
                onFiles={attach}
                onUploadFile={embedFile}
                onTrigger={picker.onTrigger}
                resolveIssueRef={(ref) => (ref.startsWith(`${prefix}-`) ? resolveIssueRef(issue.space_id, ref) : Promise.resolve(null))}
                onCreateSubIssue={(title) => createSubIssue(issue.space_id, issue.id, title)}
                onKeyDown={(e) => {
                  if (picker.onKeyDown(e)) return true;
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    void flush();
                    return true;
                  }
                  return false;
                }}
              />
            </Suspense>
            {picker.popup}
          </div>
        </AnnotatableDescription>
        {conflict && (
          <RevisionConflictCompare
            field="description"
            serverValue={issue.description ?? ''}
            localValue={draft}
            onUseServer={adoptServer}
            onKeepLocal={keepLocal}
          />
        )}
      </div>
      <AttachmentCards attachments={cards} {...removal} />
      <div className="mt-2 flex flex-wrap items-center gap-1" data-issue-reactions>
        <Reactions reactions={reactions} meId={meId} onToggle={(e, mine) => void react(e, mine)} className="" />
        <EmojiPicker
          onPick={(e) => void react(e, reactions.some((r) => r.emoji === e && r.actor_type === 'member' && r.actor_id === meId))}
          trigger={
            <TeamTip text={t('detail.reactIssue')}>
              <button
                type="button"
                aria-label={t('detail.reactIssue')}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              >
                <SmilePlus className="h-4 w-4" />
              </button>
            </TeamTip>
          }
        />
        <FileUploadButton
          onSelect={attach}
          iconClass="h-4 w-4"
          className="flex items-center gap-1 rounded-md p-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
        />
        <AttachmentTray files={[]} pending={tray.pending} />
      </div>
    </div>
  );
}
