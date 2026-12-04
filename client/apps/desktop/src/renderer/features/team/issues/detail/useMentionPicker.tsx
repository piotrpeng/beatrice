/**
 * 输入框里的 `@` 弹层（评论、任务描述、新建任务的描述共用）：成员 / 数字员工 / 小队 / @all（最近 @ 过的排前面），以及项目和任务
 * （没输入时列最近打开过的任务和项目，输入了就搜）。上下选、Enter / Tab 选中、Esc 关，选中后把 `@词` 换成结构化提及。
 *
 *   const picker = useMentionPicker({ spaceId, issueId });
 *   <CommentEditor ref={picker.editor} onTrigger={picker.onTrigger} onKeyDown={(e) => picker.onKeyDown(e)} />
 *   {picker.popup}
 */
import { AtSign } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { movePicker, scrollPickerRowIntoView } from '../../components/pickerKeys';
import type { CommentEditorHandle, ComposerTrigger } from '../../comments/CommentEditor';
import { ProjectIcon } from '../../projects/pickers';
import { recentItems } from '../../search/recent';
import { useIssueCatalog } from '../catalog';
import { StatusIcon } from '../icons';
import { mentionMarkdown, mentionText } from '../mentions';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { squadBlocked } from '../pickers';
import type { TeamIssue } from '../types';
import {
  byMentionRecency,
  isClosedIssue,
  isDemoted,
  isImeComposing,
  matchesMention,
  mentionGroupOf,
  orderMentionOptions,
  rememberMention,
  mentionRecency,
  type MentionOption,
} from './mentionOptions';

export function useMentionPicker({ spaceId, issueId, placement = 'above' }: { spaceId: string; issueId?: string; placement?: 'above' | 'below' }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const editor = useRef<CommentEditorHandle>(null);
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [active, setActive] = useState(0);
  const [issueHits, setIssueHits] = useState<TeamIssue[]>([]);
  /** issueHits 是按哪段搜索词查回来的；和当前词对不上说明还在查（弹层写「搜索中」而不是「无结果」） */
  const [hitsFor, setHitsFor] = useState('');
  const mention = trigger?.char === '@' ? trigger : null;

  // @ 弹层里的任务：输入了就搜（没输入时列最近打开过的，见下面 options）
  useEffect(() => {
    if (!mention?.query) {
      setIssueHits([]);
      setHitsFor('');
      return;
    }
    const query = mention.query;
    // 词变了 / 弹层关了：在路上的旧请求回来后不再写进候选
    let alive = true;
    const h = setTimeout(() => {
      teamApi
        .get<{ issues: TeamIssue[] }>(`/team/v1/spaces/${spaceId}/issues?q=${encodeURIComponent(query)}&limit=5`)
        .then((r) => alive && setIssueHits(r.issues ?? []))
        .catch(() => alive && setIssueHits([]))
        .finally(() => alive && setHitsFor(query));
    }, 200);
    return () => {
      alive = false;
      clearTimeout(h);
    };
  }, [mention, spaceId]);

  const options = useMemo<MentionOption[]>(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    const people: MentionOption[] = [
      ...catalog.members.map((m) => ({ kind: 'member' as const, id: m.user_id, label: m.display_name || m.username })),
      ...catalog.employees
        .filter((e) => !e.archived_at)
        .map((e) => ({ kind: 'employee' as const, id: e.id, label: e.name, hint: e.can_invoke === false ? t('assignee.noAccess') : undefined })),
      ...catalog.squads.map((s) => ({
        kind: 'squad' as const,
        id: s.id,
        label: s.name,
        hint: squadBlocked(catalog.employees, s) ? t('assignee.noAccess') : undefined,
      })),
      { kind: 'all' as const, id: 'all', label: 'all', hint: t('mention.all') },
    ].filter((o) => matchesMention(o.label, q));
    const all = byMentionRecency(people, mentionRecency(spaceId));
    const projectOption = (p: { id: string; title: string }): MentionOption => ({ kind: 'project', id: p.id, label: p.title, hint: t('mention.kind.project') });
    // 输了词：项目按名字匹配最多 2 个 + 搜到的任务；空 @：最近打开过的任务和项目按时间混排（项目取最新名字，删掉的不列）
    const candidates: MentionOption[] = q
      ? [
          ...catalog.projects.filter((p) => matchesMention(p.title, q)).slice(0, 2).map(projectOption),
          ...issueHits.map((i) => ({ kind: 'issue' as const, id: i.id, label: i.identifier, hint: i.title, status: i.status, category: i.status_category })),
        ]
      : recentItems(spaceId).flatMap((r): MentionOption[] => {
          if (r.type === 'issue') return [{ kind: 'issue', id: r.id, label: r.identifier, hint: r.title, category: r.status_category as MentionOption['category'] }];
          const p = r.type === 'project' && catalog.projects.find((x) => x.id === r.id);
          return p ? [projectOption(p)] : [];
        });
    // 人和东西都要露出来：项目 + 任务最多 4 条（已取消的排在活着的后面，不挤掉活着的名额），其余给成员 / 数字员工 / 小队
    const things = candidates
      .filter((o) => !(o.kind === 'issue' && o.id === issueId))
      .sort((a, b) => Number(isDemoted(a, q)) - Number(isDemoted(b, q)))
      .slice(0, 4);
    return orderMentionOptions([...all.slice(0, 12 - things.length), ...things], q);
  }, [mention, catalog, issueHits, issueId, spaceId, t]);
  const searching = Boolean(mention?.query) && hitsFor !== mention?.query;
  // 候选变少时（搜索回来、成员变动）active 可能越界：用夹过的下标
  const activeIndex = Math.min(active, Math.max(options.length - 1, 0));
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => scrollPickerRowIntoView(listRef.current), [activeIndex]);

  const insert = (o: MentionOption) => {
    if (!mention) return;
    if (o.kind !== 'issue' && o.kind !== 'project') rememberMention(spaceId, o);
    editor.current?.replace(mention.from, mention.to, `${mentionMarkdown(o.kind, o.id, o.label)} `);
  };

  const onTrigger = (next: ComposerTrigger | null) => {
    setTrigger(next);
    setActive(0);
  };

  /** 弹层开着时吃掉上下 / Enter / Tab / Esc；返回 true 表示处理掉了 */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (!mention || !options.length || isImeComposing(e)) return false;
    const moved = movePicker(e, activeIndex, options.length);
    if (moved !== null) {
      setActive(moved);
      return true;
    }
    if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
      insert(options[activeIndex]);
      return true;
    }
    if (e.key === 'Escape') {
      setTrigger(null);
      return true;
    }
    return false;
  };

  const popup =
    mention && (options.length > 0 || mention.query) ? (
      <div
        ref={listRef}
        role="listbox"
        data-picker-keys=""
        aria-label={t('mention.label')}
        className={cn(
          'absolute left-2 z-[10001] max-h-72 w-80 max-w-[calc(100%-16px)] overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]',
          placement === 'above' ? 'bottom-full mb-1' : 'top-full mt-1',
        )}
      >
        {options.length === 0 && (
          <div className="px-2 py-1.5 text-xs text-[var(--text-tertiary)]">{t(searching ? 'mention.searching' : 'mention.noResults')}</div>
        )}
        {options.map((o, i) => {
          const group = mentionGroupOf(o, mention.query);
          const header = group !== (i > 0 ? mentionGroupOf(options[i - 1], mention.query) : null) ? group : null;
          const closed = isClosedIssue(o);
          return (
            <div key={`${o.kind}:${o.id}`}>
              {header && <div className="px-2 pb-0.5 pt-1 text-xs text-[var(--text-tertiary)]">{t(`mention.group.${header}`)}</div>}
              <button
                type="button"
                role="option"
                aria-selected={i === activeIndex}
                title={o.hint ? `${o.label} · ${o.hint}` : o.label}
                className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm', i === activeIndex && 'bg-[var(--surface-hover)]', closed && 'opacity-60')}
                onMouseDown={(e) => {
                  e.preventDefault();
                  insert(o);
                }}
              >
                {o.kind === 'all' ? (
                  <AtSign className="h-4 w-4" />
                ) : o.kind === 'project' ? (
                  <ProjectIcon value={catalog.projects.find((p) => p.id === o.id)?.icon ?? ''} size={15} />
                ) : o.kind === 'issue' ? (
                  <StatusIcon status={o.status ? catalog.status(o.status) : undefined} category={o.category} />
                ) : (
                  <ActorAvatar name={o.label} type={o.kind} id={o.id} />
                )}
                <span className={cn('truncate', o.kind === 'issue' ? 'shrink-0 font-mono text-xs' : 'min-w-0 flex-1')}>{mentionText(o.kind, o.label)}</span>
                {/* 右边写清是成员、数字员工还是小队（不可用时写原因）；类型列不让长名字挤掉，任务标题可以截 */}
                {(o.hint || o.kind === 'member' || o.kind === 'employee' || o.kind === 'squad') && (
                  <span
                    className={cn(
                      'ml-auto truncate text-xs text-[var(--text-tertiary)]',
                      o.kind === 'issue' ? 'min-w-0' : 'shrink-0 max-w-[45%]',
                      closed && o.kind === 'issue' && 'line-through',
                    )}
                  >
                    {o.hint ?? t(`mention.kind.${o.kind}`)}
                  </span>
                )}
              </button>
            </div>
          );
        })}
      </div>
    ) : null;

  return { editor, trigger, mention, active: activeIndex, options, onTrigger, onKeyDown, popup, setTrigger };
}
