import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { SmilePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { IssueDetailContent, IssueDiscussion } from '../issues/detail/IssueDetailContent';
import { TeamPage } from '../components/TeamPage';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';

import { decodeTeamError, qs, teamApi } from '../api';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { useTeamEvents } from '../events';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import type { TeamSpace, TeamSpacesState } from '../useTeamSpaces';
import { EmojiPicker } from '../issues/detail/Reactions';
import { ProjectProgress, type ProjectProgressData } from '../projects/ProjectProgress';
import { ModeSwitcher } from '../ModeSwitcher';
import { teamMode } from '../modeStore';

interface GuestIssue {
  id: string;
  identifier: string;
  title: string;
  status: string;
}

interface GuestIssueDetail extends GuestIssue {
  description: string;
  subscribed: boolean;
  can_undo_unsubscribe: boolean;
  active_employee: { name: string; started_at: string | null } | null;
  mention_candidates: { id: string; name: string }[];
  comments: {
    id: string; content: string; author: string; mine: boolean; deleted: boolean; revision: number;
    reactions: { emoji: string; count: number; mine: boolean }[];
    attachments: { id: string; blob_id: string; filename: string }[];
  }[];
}

export function GuestSpace({ space, spaces }: { space: TeamSpace; spaces: TeamSpacesState }) {
  const { t, i18n } = useTranslation(['teamSpaces', 'teamProjects']);
  const navigate = useNavigate();
  const { dataOwnerId } = useAuth();
  const { pathname } = useLocation();
  const participating = pathname.endsWith('/participating');
  const showNotices = pathname.endsWith('/inbox');
  const issueId = pathname.match(/\/issues\/([^/]+)$/)?.[1] ?? '';
  const projectId = pathname.match(/\/projects\/([^/]+)$/)?.[1] ?? '';
  const projectsPath = teamPath(space.id, 'projects');
  const base = `/team/v1/spaces/${encodeURIComponent(space.id)}/guest`;
  const key = ['team', 'guest', space.id, dataOwnerId] as const;
  const [query, setQuery] = useState('');
  const [comment, setComment] = useState('');
  const [editing, setEditing] = useState<{ id: string; revision: number } | null>(null);
  const [before, setBefore] = useState('');
  const [activityPage, setActivityPage] = useState<'issues' | 'activity'>('issues');
  const [busy, setBusy] = useState(false);
  const projects = useQuery({ queryKey: [...key, 'projects'], queryFn: () =>
    teamApi.get<{ id: string; title: string; description: string }[]>(`${base}/projects`) }, teamQueryClient);
  const issues = useQuery({ queryKey: [...key, 'issues', projectId, query, participating], enabled: !issueId && !showNotices, queryFn: () =>
    teamApi.get<GuestIssue[]>(`${base}/issues${qs({ project_id: projectId, q: query, ...(participating && { participating: 'true' }) })}`) }, teamQueryClient);
  const detail = useQuery({ queryKey: [...key, 'detail', issueId], enabled: !!issueId,
    queryFn: () => teamApi.get<GuestIssueDetail>(`${base}/issues/${issueId}`) }, teamQueryClient);
  const notices = useQuery({ queryKey: [...key, 'notices'], queryFn: () =>
    teamApi.get<{ id: string; issue_id: string; title: string; read: boolean }[]>(`${base}/notices`) }, teamQueryClient);

  const prefs = useQuery({ queryKey: [...key, 'preferences'], enabled: showNotices, queryFn: () =>
    teamApi.get<{ archive_on_comment: boolean }>(`${base}/notification-preferences`) }, teamQueryClient);
  const progress = useQuery({ queryKey: [...key, 'progress', projectId], enabled: !!projectId, queryFn: () =>
    teamApi.get<Omit<ProjectProgressData, 'assignees' | 'labels'>>(`${base}/projects/${projectId}/progress`) }, teamQueryClient);
  const activity = useQuery({ queryKey: [...key, 'activity', projectId, before], enabled: !!projectId && activityPage === 'activity',
    queryFn: () => teamApi.get<{ entries: { id: string; action: string; author: string; created_at: string;
      issue: { id: string; identifier: string; title: string } }[]; next_cursor: string | null }>(
      `${base}/projects/${projectId}/activity${qs({ before })}`) }, teamQueryClient);

  useEffect(() => { setComment(''); setEditing(null); }, [issueId, dataOwnerId, space.id]);
  useEffect(() => { setBefore(''); setActivityPage('issues'); }, [projectId]);
  useTeamEvents((event) => {
    if (event.type === 'reset' || (event.space_id === space.id && event.type.startsWith('guest:'))) {
      void teamQueryClient.invalidateQueries({ queryKey: key });
    }
  });

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await teamQueryClient.invalidateQueries({ queryKey: key });
    } catch (error) {
      toast.error(decodeTeamError(error).message);
    } finally {
      setBusy(false);
    }
  };

  const issue = detail.isError ? null : detail.data;
  const selected = projects.data?.find((row) => row.id === projectId);
  const unread = notices.isError ? 0 : notices.data?.filter((notice) => !notice.read).length ?? 0;

  const issuePath = `${base}/issues/${issueId}`;
  const commentPath = (id: string) => `${issuePath}/comments/${encodeURIComponent(id)}`;
  const subscribe = (action: string) => void act(() => teamApi.put(`${issuePath}/subscription`, { action }));
  const react = (id: string, emoji: string, active: boolean) =>
    void act(() => teamApi.put(`${commentPath(id)}/reaction`, { emoji, active }));
  const stopEditing = () => { setComment(''); setEditing(null); };

  return (
    <div className="flex h-full min-h-0 w-full text-sm">
      <aside aria-label={t('roles.guest')} className="flex w-52 max-w-[36%] shrink-0 flex-col gap-1 overflow-y-auto border-r border-[var(--border-default)] px-2 py-3">
        <div className="mb-2 flex items-center gap-1.5 px-2">
          <span className="min-w-0 flex-1 truncate font-medium" title={space.name}>{space.name}</span>
          <ModeSwitcher compact current={teamMode(space.id)} state={spaces} />
        </div>
        <Link to={teamPath(space.id, 'participating')} aria-current={participating ? 'page' : undefined}
          className="rounded px-2 py-1.5 hover:bg-sidebar-item-hover aria-[current=page]:bg-sidebar-item-hover">{t('guest.participating')}</Link>
        <Link to={teamPath(space.id, 'inbox')} aria-current={showNotices ? 'page' : undefined}
          className="rounded px-2 py-1.5 hover:bg-sidebar-item-hover aria-[current=page]:bg-sidebar-item-hover">
          {t('guest.notifications')}{unread ? ` (${unread})` : ''}
        </Link>
        <Link to={projectsPath} aria-current={!issueId && !projectId && !showNotices && !participating ? 'page' : undefined}
          className="rounded px-2 py-1.5 hover:bg-sidebar-item-hover aria-[current=page]:bg-sidebar-item-hover">{t('guest.projects')}</Link>
        {projects.data?.map((project) => (
          <Link key={project.id} to={teamPath(space.id, `projects/${encodeURIComponent(project.id)}`)}
            aria-current={project.id === projectId ? 'page' : undefined}
            className="truncate rounded px-2 py-1.5 pl-4 hover:bg-sidebar-item-hover aria-[current=page]:bg-sidebar-item-hover"
            title={project.title}>{project.title}</Link>
        ))}
      </aside>
      <TeamPage title={<TeamBreadcrumb segments={[{ label: space.name, to: projectsPath }]}
        leaf={issue?.identifier ?? selected?.title ?? t(showNotices ? 'guest.notifications' : participating ? 'guest.participating' : 'guest.projects')} />}
        embedded windowInset={false}>
      <div className={issueId ? undefined : 'mx-auto w-full max-w-4xl px-5 py-4'}>
      {showNotices && <section className="mb-4 grid gap-1 rounded border border-[var(--border-default)] p-3">
        {prefs.data && <label className="flex items-center gap-2">
          <input type="checkbox" checked={prefs.data.archive_on_comment} disabled={busy}
            onChange={(event) => { const checked = event.currentTarget.checked; void act(() =>
              teamApi.put(`${base}/notification-preferences`, { archive_on_comment: checked })); }} />
          {t('guest.archiveOnComment')}
        </label>}
        {notices.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void notices.refetch()} />
          : notices.data?.length ? notices.data.map((notice) => (
            <button type="button" className="truncate rounded p-1.5 text-left hover:bg-sidebar-item-hover" key={notice.id}
              onClick={() => {
                navigate(teamPath(space.id, `issues/${encodeURIComponent(notice.issue_id)}`));
                if (!notice.read) void act(() => teamApi.post(`${base}/notices/${encodeURIComponent(notice.id)}/read`));
              }}>{notice.title}</button>
          )) : <p className="text-muted-foreground">{t('guest.noNotices')}</p>}
      </section>}
      {showNotices ? null : issueId ? (
        <>
          {detail.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void detail.refetch()} />
            : !issue ? <SkeletonDetail /> : (
              <IssueDetailContent>
                <h2 className="break-words text-xl font-semibold">{issue.title}</h2>
                <p className="my-3 whitespace-pre-wrap break-words">{issue.description}</p>
                {issue.active_employee && <p className="mb-2 text-muted-foreground">
                  {t('guest.employeeWorking', { name: issue.active_employee.name })}
                </p>}
                <IssueDiscussion actions={<div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => subscribe(issue.subscribed ? 'unsubscribe' : 'subscribe')}>
                    {t(issue.subscribed ? 'guest.unsubscribe' : 'guest.subscribe')}
                  </Button>
                  {issue.subscribed && <Button size="sm" tone="quiet" disabled={busy} onClick={() => subscribe('subtree')}>
                    {t('guest.unsubscribeSubtree')}
                  </Button>}
                  {issue.can_undo_unsubscribe && <Button size="sm" tone="quiet" disabled={busy} onClick={() => subscribe('undo')}>
                    {t('guest.undoUnsubscribe')}
                  </Button>}
                </div>}>
                <ul className="my-4 divide-y divide-[var(--border-default)]">
                  {issue.comments.map((entry) => (
                    <li key={entry.id} className="py-3">
                      {entry.deleted ? <p className="text-muted-foreground">{t('guest.commentDeleted')}</p> : <>
                        <p className="mb-1 text-xs text-muted-foreground">{entry.author || t('guest.employee')}</p>
                        <p className="whitespace-pre-wrap break-words">
                          {entry.content.replace(/\[(@?[^\]]+)\]\(mention:\/\/member\/[\w-]+\)/g, '$1')}
                        </p>
                        {entry.attachments.map((file) => <Button key={file.id} size="sm" tone="quiet"
                          className="min-w-0 max-w-full" title={file.filename} onClick={() => void act(() => teamApi.saveBlob(file.blob_id, file.filename))}>
                          <span className="truncate">{file.filename}</span>
                        </Button>)}
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {entry.reactions.map((reaction) => <Button key={reaction.emoji} size="sm" tone="quiet"
                            disabled={busy} aria-pressed={reaction.mine} onClick={() => react(entry.id, reaction.emoji, !reaction.mine)}>
                            {reaction.emoji} {reaction.count}
                          </Button>)}
                          <EmojiPicker onPick={(emoji) => react(entry.id, emoji, true)} trigger={
                            <Button size="sm" tone="quiet" disabled={busy} aria-label={t('guest.react')}><SmilePlus size={16} /></Button>
                          } />
                          {entry.mine && <>
                            <Button size="sm" tone="quiet" disabled={busy} onClick={() => {
                              setEditing({ id: entry.id, revision: entry.revision }); setComment(entry.content);
                            }}>{t('guest.edit')}</Button>
                            <Button size="sm" tone="quiet" disabled={busy} onClick={() => {
                              if (!window.confirm(t('guest.confirmDelete'))) return;
                              void act(async () => {
                                await teamApi.del(commentPath(entry.id));
                                if (editing?.id === entry.id) stopEditing();
                              });
                            }}>{t('guest.delete')}</Button>
                            <label className="relative cursor-pointer rounded px-2 py-1 hover:bg-[var(--surface-hover)] focus-within:ring-2">
                              {t('guest.attach')}
                              <input type="file" disabled={busy || editing?.id === entry.id} className="sr-only" onChange={(event) => {
                                const file = event.currentTarget.files?.[0];
                                event.currentTarget.value = '';
                                if (file) void act(() => teamApi.upload(space.id, { filePath: window.electronAPI.getFilePath(file),
                                  filename: file.name, contentType: file.type, guestCommentId: entry.id }));
                              }} />
                            </label>
                          </>}
                        </div>
                      </>}
                    </li>
                  ))}
                </ul>
                <Textarea aria-label={t(editing ? 'guest.edit' : 'guest.comment')} placeholder={t('guest.comment')}
                  value={comment} onChange={setComment} maxLength={10000} rows={3} />
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {!!issue.mention_candidates.length && <select className="max-w-full rounded border border-[var(--border-default)] bg-transparent p-1"
                    aria-label={t('guest.mention')} value="" onChange={(event) => {
                      const person = issue.mention_candidates.find((candidate) => candidate.id === event.target.value);
                      if (!person) return;
                      const mention = `[@${person.name.replace(/[\[\]\n]/g, '')}](mention://member/${person.id})`;
                      setComment((text) => `${text}${text ? ' ' : ''}${mention} `.length <= 10000
                        ? `${text}${text ? ' ' : ''}${mention} ` : text);
                    }}>
                    <option value="">{t('guest.mention')}</option>
                    {issue.mention_candidates.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
                  </select>}
                  {editing && <Button size="sm" variant="secondary" onClick={stopEditing}>{t('guest.cancel')}</Button>}
                  <Button size="sm" variant="cta" disabled={busy || !comment.trim()} onClick={() => void act(async () => {
                    if (editing) await teamApi.patch(commentPath(editing.id), { content: comment, expected_revision: editing.revision });
                    else await teamApi.post(`${issuePath}/comments`, { content: comment });
                    stopEditing();
                  })}>{t(editing ? 'guest.save' : 'guest.send')}</Button>
                </div>
              </IssueDiscussion>
              </IssueDetailContent>
            )}
        </>
      ) : projects.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void projects.refetch()} /> : (
        <>
          {selected?.description && <p className="mb-3 whitespace-pre-wrap break-words">{selected.description}</p>}
          {selected && <>
            {progress.data && <div className="mb-4 max-w-4xl"><ProjectProgress data={progress.data} dueDate={null} /></div>}
            {progress.isError && <LoadFailed message={t('guest.loadFailed')} onRetry={() => void progress.refetch()} />}
            <div className="mb-3 flex gap-2">
              <Button size="sm" variant="secondary" tone={activityPage === 'issues' ? 'default' : 'quiet'}
                onClick={() => setActivityPage('issues')}>{t('tabs.issues', { ns: 'teamProjects' })}</Button>
              <Button size="sm" variant="secondary" tone={activityPage === 'activity' ? 'default' : 'quiet'}
                onClick={() => setActivityPage('activity')}>{t('tabs.activity', { ns: 'teamProjects' })}</Button>
            </div>
          </>}
          {selected && activityPage === 'activity' ? (
            activity.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void activity.refetch()} />
              : !activity.data ? <SkeletonDetail /> : <ul className="divide-y divide-[var(--border-default)]">
                {activity.data.entries.map((entry) => <li key={entry.id} className="flex flex-wrap items-baseline gap-2 py-2">
                  <time dateTime={entry.created_at} className="text-muted-foreground">
                    {new Date(entry.created_at).toLocaleString(i18n.language)}
                  </time>
                  <span>{entry.author || t('activity.system', { ns: 'teamProjects' })} {t(`activity.${entry.action}`, { ns: 'teamProjects' })}</span>
                  <Link to={teamPath(space.id, `issues/${encodeURIComponent(entry.issue.id)}`)} className="min-w-0 break-words underline">
                    {entry.issue.identifier} {entry.issue.title}
                  </Link>
                </li>)}
                {!activity.data.entries.length && <li>{t('activity.empty', { ns: 'teamProjects' })}</li>}
                {activity.data.next_cursor && <li><Button size="sm" tone="quiet" onClick={() =>
                  setBefore(activity.data!.next_cursor!)}>{t('activity.more', { ns: 'teamProjects' })}</Button></li>}
              </ul>
          ) : <>
          <Input ariaLabel={t('guest.search')} placeholder={t('guest.search')} value={query} onChange={setQuery}
            maxLength={256} className="mb-3 w-full max-w-md" />
          {issues.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void issues.refetch()} />
            : !issues.data ? <SkeletonDetail /> : (
              <ul className="divide-y divide-[var(--border-default)]">
                {issues.data.map((item) => (
                  <li key={item.id}>
                    <Link to={teamPath(space.id, `issues/${encodeURIComponent(item.id)}`)}
                      className="flex min-w-0 items-center gap-2 rounded py-2 hover:bg-sidebar-item-hover">
                      <span className="shrink-0 text-muted-foreground">{item.identifier}</span>
                      <span className="truncate">{item.title}</span>
                    </Link>
                  </li>
                ))}
                {!issues.data.length && <li className="py-2 text-muted-foreground">{t('guest.noIssues')}</li>}
              </ul>
            )}
          </>}
        </>
      )}
      </div>
      </TeamPage>
    </div>
  );
}
