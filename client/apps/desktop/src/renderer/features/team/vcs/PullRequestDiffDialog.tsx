/**
 * 任务详情里直接看 MR 的改动（Multica #6478）：服务端用团队空间的 GitLab 连接取逐文件 diff，
 * 这里把每个文件的 unified diff 拆回改前 / 改后两段（hunk 之间用一行 ⋯ 隔开），交给共用的 FileChangeGroup / DiffView 画。
 * 文件太多或太大被截断时，底部引导去 GitLab 看完整的。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { FileChangeGroup, type FileChange } from '@/components/diff-panel/FileChangeGroup';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';

import { decodeTeamError, teamApi } from '../api';
import { DialogHeader } from '../issues/DialogHeader';
import { teamQueryClient } from '../query/client';
import type { TeamPullRequest } from './types';

export interface PullRequestDiffFile {
  old_path: string;
  new_path: string;
  status: 'added' | 'deleted' | 'renamed' | 'modified';
  diff: string;
  too_large: boolean;
}

export interface PullRequestDiff {
  files: PullRequestDiffFile[];
  truncated: boolean;
  web_url: string;
}

/** 一个文件的 unified diff → 改前 / 改后两段文本；hunk 之间插一行「⋯」，两边都有、算作没变的上下文。 */
export function splitUnifiedDiff(diff: string): { oldContent: string; newContent: string } {
  const before: string[] = [];
  const after: string[] = [];
  let started = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      if (started) {
        before.push('⋯');
        after.push('⋯');
      }
      started = true;
      continue;
    }
    if (!started || line.startsWith('\\')) continue; // 「\ No newline at end of file」不是内容
    const body = line.slice(1);
    if (line.startsWith('-')) before.push(body);
    else if (line.startsWith('+')) after.push(body);
    else if (line.startsWith(' ') || line === '') {
      before.push(body);
      after.push(body);
    }
  }
  // split 出来的最后一个空串不是一行
  if (before.at(-1) === '' && after.at(-1) === '') {
    before.pop();
    after.pop();
  }
  return { oldContent: before.join('\n'), newContent: after.join('\n') };
}

export function toFileChange(f: PullRequestDiffFile): FileChange {
  const { oldContent, newContent } = splitUnifiedDiff(f.diff);
  const path = f.status === 'renamed' ? `${f.old_path} → ${f.new_path}` : f.new_path || f.old_path;
  return {
    path,
    kind: f.status === 'added' ? 'added' : f.status === 'deleted' ? 'removed' : 'modified',
    // GitLab 没给 diff 文本（太大 / 二进制）：按二进制那样只写一句说明
    isBinary: f.too_large,
    oldContent,
    newContent,
    oldSize: 0,
    newSize: 0,
  };
}

export function PullRequestDiffDialog({
  issueId,
  pr,
  open,
  onOpenChange,
}: {
  issueId: string;
  pr: TeamPullRequest;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('teamVcs');
  const query = useQuery(
    {
      queryKey: ['team', 'pull-request-diff', issueId, pr.id, pr.head_sha],
      queryFn: () => teamApi.get<PullRequestDiff>(`/team/v1/issues/${issueId}/pull-requests/${pr.id}/diff`),
      enabled: open,
      staleTime: 60_000,
    },
    teamQueryClient,
  );
  const data = query.data;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-[80vh] w-[960px] max-w-[calc(100vw-48px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('diff.title', { number: pr.number })} subtitle={pr.title} />
          <div className="min-h-0 flex-1 overflow-auto px-6 pb-5" data-pr-diff>
            {query.isPending && <p className="py-6 text-13 text-[var(--text-secondary)]">{t('diff.loading')}</p>}
            {query.isError && (
              <p className="py-6 text-13 text-[var(--error-fg)]">{decodeTeamError(query.error).message}</p>
            )}
            {data && data.files.length === 0 && (
              <p className="py-6 text-13 text-[var(--text-secondary)]">{t('diff.empty')}</p>
            )}
            {data && data.files.length > 0 && (
              <ul className="flex flex-col gap-2">
                {data.files.map((f) => (
                  <FileChangeGroup key={`${f.old_path}→${f.new_path}`} change={toFileChange(f)} defaultExpanded={data.files.length <= 5} />
                ))}
              </ul>
            )}
            {data?.web_url && (
              <div className="mt-3 flex items-center gap-2 text-13 text-[var(--text-secondary)]">
                {data.truncated && <span>{t('diff.truncated')}</span>}
                <Button size="sm" variant="secondary" onClick={() => void window.electronAPI.openExternal(data.web_url)}>
                  <ExternalLink size={14} />
                  {t('diff.openInGitlab')}
                </Button>
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
