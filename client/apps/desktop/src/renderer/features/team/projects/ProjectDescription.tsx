/**
 * 项目详情的描述（照 Multica project-detail 的 ContentEditor，debounceMs 1500）：常驻的所见即所得编辑器，
 * 点哪里光标就落在哪里，没有「编辑 / 保存 / 取消」；停笔 1.5 秒自动保存，离开页面、关窗前补存。
 * 保存失败不关编辑器、不丢字：编辑器里的内容原样留着，下面写失败原因和「重试」，再改一笔也会重新保存。
 * 别人改了描述（项目事件刷新进来）时，自己没有未存的改动才换成新内容。
 * 和任务描述一样：打 `@` 选成员 / 数字员工 / 小队 / 项目 / 任务，打完任务编号变任务提及。项目描述不收文件，只收文字和引用。
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { decodeTeamError, teamApi } from '../api';
import { resolveIssueRef } from '../issues/detail/CommentComposer';
import { DESCRIPTION_AUTOSAVE_MS } from '../issues/detail/IssueDescription';
import { useMentionPicker } from '../issues/detail/useMentionPicker';
import type { TeamProject } from './model';

const CommentEditor = lazy(() => import('../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

export function ProjectDescription({
  spaceId,
  projectId,
  value,
  onSaved,
  compact = false,
}: {
  spaceId: string;
  projectId: string;
  value: string;
  compact?: boolean;
  onSaved: (project: TeamProject) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [editorKey, setEditorKey] = useState(0);
  const [error, setError] = useState('');
  const picker = useMentionPicker({ spaceId, placement: 'below' });
  /** base：服务端上次给的描述；draft：编辑器里现在的内容；saving：有一次保存在路上 */
  const s = useRef({ base: value, draft: value, timer: undefined as ReturnType<typeof setTimeout> | undefined, saving: false, again: false });
  const cb = useRef({ projectId, onSaved });
  cb.current = { projectId, onSaved };

  const save = useCallback(async (): Promise<void> => {
    const st = s.current;
    clearTimeout(st.timer);
    if (st.saving) {
      st.again = true;
      return;
    }
    const sent = st.draft;
    if (sent === st.base) return;
    st.saving = true;
    try {
      const next = await teamApi.patch<TeamProject>(`/team/v1/projects/${cb.current.projectId}`, { description: sent });
      st.base = next.description ?? sent;
      setError('');
      cb.current.onSaved(next);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      st.saving = false;
      if (st.again) {
        st.again = false;
        if (st.draft !== st.base) void save();
      }
    }
  }, []);

  useEffect(() => {
    const onHide = () => void save();
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      void save();
    };
  }, [save]);

  // 没有未存的改动时，服务端的描述变了（别人改的）：编辑器换成新内容
  useEffect(() => {
    const st = s.current;
    if (value === st.base || st.draft !== st.base) return;
    st.base = value;
    st.draft = value;
    setEditorKey((k) => k + 1);
  }, [value]);

  const onChange = (md: string) => {
    const st = s.current;
    st.draft = md;
    clearTimeout(st.timer);
    st.timer = setTimeout(() => void save(), DESCRIPTION_AUTOSAVE_MS);
  };

  return (
    <div className="relative">
      <Suspense fallback={<div className={compact ? "min-h-8" : "min-h-[96px]"} />}>
        <CommentEditor
          key={editorKey}
          ref={picker.editor}
          lists
          initial={value}
          label={t('detail.descriptionPlaceholder')}
          className={compact ? "min-h-8 p-1 text-sm" : "min-h-[96px] p-1 text-sm"}
          onChange={onChange}
          onTrigger={picker.onTrigger}
          resolveIssueRef={(ref) => resolveIssueRef(spaceId, ref)}
          onKeyDown={(e) => {
            if (picker.onKeyDown(e)) return true;
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              void save();
              return true;
            }
            return false;
          }}
        />
      </Suspense>
      {picker.popup}
      {error && (
        <p role="alert" className="mt-1 flex items-center gap-2 text-xs text-[var(--error-fg)]">
          <span>{t('detail.descriptionSaveFailed', { error })}</span>
          <button type="button" className="underline" onClick={() => void save()}>
            {t('detail.descriptionRetry')}
          </button>
        </p>
      )}
    </div>
  );
}
