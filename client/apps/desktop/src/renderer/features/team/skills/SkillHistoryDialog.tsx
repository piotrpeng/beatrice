/**
 * Skill 历史版本（第 29 项，照 Paperclip company_skill_versions）：左边版本列表（第 N 版、谁改的、什么时候、是不是恢复来的、
 * 正文大小），右边是选中版本到当前版本的差异（名称 / 描述 + 每个变了的文件一段逐行 diff）。
 * 能管这个 Skill 的人可以「恢复为新版本」：页面内再确认一次，旧版本的内容存成新的一版，当前内容仍留在历史里。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { History, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DiffView } from '@/components/chat/DiffView';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { skillKeys, skillVersionDetailOptions, skillVersionsOptions } from '../query/pageQueries';
import { useTeamQuery } from '../query/useTeamQuery';
import {
  formatBytes,
  skillErrorText,
  snapshotChanges,
  type SkillVersion,
  type SkillVersionDetail,
  type TeamSkillDetail,
} from './skills';

export function SkillHistoryDialog({ skill, open, onOpenChange, onRestored }: {
  skill: TeamSkillDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRestored: (skill: TeamSkillDetail) => void;
}) {
  const { t, i18n } = useTranslation('teamSkills');
  const spaceId = skill.space_id;
  const { data: versions } = useTeamQuery<SkillVersion[]>(skillVersionsOptions(spaceId, skill.id, open), []);
  const [selected, setSelected] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // 默认选上一版（和当前比才有东西看）；只有一版就选它
  const shown = selected ?? versions.find((v) => v.version !== skill.version)?.version ?? versions[0]?.version ?? null;
  const detail = useQuery({ ...skillVersionDetailOptions(spaceId, skill.id, shown), enabled: open && shown !== null }, teamQueryClient).data ?? null;

  useEffect(() => {
    setConfirming(false);
  }, [open, shown]);

  const changes = useMemo(() => detail && snapshotChanges(detail, skill), [detail, skill]);
  const when = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const who = (v: SkillVersion) => (v.created_by_type === 'system'
    ? t('history.byLegacy')
    : v.created_by_type === 'employee' ? t('history.byEmployee', { name: v.created_by_name }) : v.created_by_name);

  const restore = async () => {
    if (shown === null) return;
    setRestoring(true);
    try {
      const next = await teamApi.post<TeamSkillDetail>(`/team/v1/skills/${encodeURIComponent(skill.id)}/versions/${shown}/restore`, { expected_version: skill.version });
      onRestored(next);
      toast.success(t('history.restored', { from: shown, version: next.version }));
      setSelected(null);
      void teamQueryClient.invalidateQueries({ queryKey: skillKeys.versions(spaceId, skill.id) });
    } catch (e) {
      toast.error(skillErrorText(t, e));
    } finally {
      setRestoring(false);
      setConfirming(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-[80vh] w-[1000px] max-w-[calc(100vw-32px)] flex-col gap-3 p-4"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <div className="flex min-w-0 items-center gap-2">
            <History size={16} className="shrink-0 text-[var(--text-secondary)]" />
            <Dialog.Title className="min-w-0 flex-1 truncate text-sm font-medium">
              {t('history.title', { name: skill.name })}
            </Dialog.Title>
            <Dialog.Close aria-label={t('create.close')} className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          <div className="flex min-h-0 flex-1 gap-3">
            <ul className="flex w-64 shrink-0 flex-col gap-1 overflow-auto" aria-label={t('history.list')}>
              {versions.map((v) => (
                <li key={v.version}>
                  <button type="button" aria-current={v.version === shown || undefined} onClick={() => setSelected(v.version)}
                    className={cn('flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-12',
                      v.version === shown ? 'bg-[var(--settings-btn-secondary-bg)]' : 'hover:bg-[var(--surface-hover)]')}>
                    <span className="flex items-center gap-1.5 text-13 font-medium text-[var(--text-primary)]">
                      {t('history.version', { version: v.version })}
                      {v.version === skill.version && (
                        <span className="rounded bg-[var(--surface-chip)] px-1.5 text-11 font-normal text-[var(--text-secondary)]">
                          {t('history.current')}
                        </span>
                      )}
                    </span>
                    <span className="truncate text-[var(--text-secondary)]">{[who(v), when(v.created_at)].filter(Boolean).join(' · ')}</span>
                    {v.restored_from_version !== null && (
                      <span className="text-[var(--text-secondary)]">{t('history.restoredFrom', { version: v.restored_from_version })}</span>
                    )}
                    <span className="text-11 text-[var(--text-tertiary)]">
                      {t('history.size', { size: formatBytes(v.content_size), files: v.file_count })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <section className="flex min-w-0 flex-1 flex-col gap-2 overflow-auto border-l border-[var(--border-default)] pl-3">
              {shown !== null && (
                <div className="flex min-h-8 flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 text-13 text-[var(--text-secondary)]">
                    {shown === skill.version
                      ? t('history.isCurrent')
                      : t('history.compare', { version: shown, current: skill.version })}
                  </span>
                  {skill.can_manage && shown !== skill.version && !confirming && (
                    <Button size="xs" variant="secondary" onClick={() => setConfirming(true)}>{t('history.restore')}</Button>
                  )}
                </div>
              )}
              {confirming && shown !== null && (
                <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2 text-13">
                  <span className="min-w-0 flex-1">{t('history.confirm', { version: shown, next: skill.version + 1, current: skill.version })}</span>
                  <Button size="xs" variant="secondary" tone="quiet" onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
                  <Button size="xs" variant="primary" loading={restoring} onClick={() => void restore()}>{t('history.restoreConfirm')}</Button>
                </div>
              )}
              {changes && shown !== skill.version && changes.meta.length === 0 && changes.files.length === 0 && (
                <p className="text-13 text-[var(--text-tertiary)]">{t('history.same')}</p>
              )}
              {changes?.meta.map((m) => (
                <div key={m.field} className="text-13">
                  <span className="text-[var(--text-secondary)]">{t('history.field', { field: t(`fields.${m.field}`) })} </span>
                  <span className="text-[var(--diff-del-fg)] line-through">{m.before || '—'}</span>
                  {' → '}
                  <span className="text-[var(--diff-add-fg)]">{m.after || '—'}</span>
                </div>
              ))}
              {changes?.files.map((f) => (
                <div key={f.path} className="flex flex-col gap-1">
                  <div className="flex items-center gap-2 font-mono text-12">
                    <span className="truncate">{f.path}</span>
                    <span className="shrink-0 font-sans text-11 text-[var(--text-tertiary)]">{t(`history.kind.${f.kind}`)}</span>
                  </div>
                  <DiffView oldString={f.before} newString={f.after} contextLines={3} />
                </div>
              ))}
            </section>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
