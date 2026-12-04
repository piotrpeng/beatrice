/**
 * 项目文件：一个地方看项目的所有资源（接口见 server/control-plane/awb_cp/team/project_files.py）。网盘式列表，不照搬 Solo 的文件浏览：
 *
 * - 顶部：资源切换、路径导航；共享文件夹另有「上传」（下拉选文件或文件夹）「新建文件夹」「最近删除」
 * - 列表：文件夹在前；每行名称、大小、最近谁改的、在哪个任务里改的、时间。点文件夹进去，点文件弹出团队附件那个预览
 *   （同一目录左右翻），Office 这类在预览里「用系统程序打开」。冲突时另存的副本带「副本」标记
 * - 共享文件夹：整个列表区能拖入本机文件 / 文件夹上传；每行「…」里下载、改名、看历史（可下载旧版、恢复）、删除
 * - Git 仓库：经空间连的 GitLab 只读浏览默认分支；SSH 机器经执行节点只读浏览常用目录
 * - 别人（含数字员工运行结束同步）改了共享文件夹：实时事件 project_files:changed 到了就刷新
 */
import { skipToken, useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronDown, Download, File, Folder, FolderPlus, History, Pencil, Trash2, Undo2, Upload } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { formatRelative } from '@/hooks/useRelativeTime';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed, SkeletonRows } from '../components/LoadStates';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { TeamPage } from '../components/TeamPage';
import { AttachmentPreviewLayer } from '../issues/attachments';
import { teamPath, useTeamSpaceId } from '../nav';
import { Field, ProjectDialog } from '../projects/controls';
import { actorName, isGit, isShared, projectFileUrl, resourceTitle, useSpaceActors, type TeamProjectResource } from '../projects/model';
import { resourceSummary } from '../projects/ResourceDialog';
import { refreshTeamQueries, teamQueryClient } from '../query/client';
import { projectFileKeys } from '../query/pageQueries';
import { projectDetailOptions, projectResourcesOptions } from '../query/pageQueries';
import { formatBytes } from '../skills/skills';

export interface FileEntry {
  path: string;
  name: string;
  kind: 'file' | 'dir';
  size_bytes?: number;
  blob_oid?: string;
  item_count?: number;
  conflict_of?: string;
  updated_by_type?: string;
  updated_by_id?: string;
  issue_id?: string | null;
  updated_at?: string;
}

interface FileVersion {
  id: string;
  path: string;
  action: string;
  size_bytes: number;
  actor_type: string;
  actor_id: string;
  issue_id: string | null;
  created_at: string;
  deleted_at?: string;
}

const NO_RESOURCES: TeamProjectResource[] = [];
const NO_ENTRIES: FileEntry[] = [];
const ROW = 'grid grid-cols-[minmax(0,1fr)_88px_minmax(0,140px)_120px_32px] items-center gap-3 px-3';

type GitFileSizes = Record<string, number>;
const GIT_SIZE_BATCH = 50;
const GIT_SIZE_LOOKUP_BUDGET_MS = 10_000;

function useGitFileSizes(resourceId: string | null, path: string, listingUpdatedAt: number, entries: FileEntry[]) {
  const listRef = useRef<HTMLDivElement>(null);
  const visible = useRef(new Set<string>());
  const [observedEntries, setObservedEntries] = useState<FileEntry[]>();
  const canObserve = typeof IntersectionObserver !== 'undefined';
  useEffect(() => {
    const list = listRef.current;
    if (!resourceId || !list || !entries.length || !canObserve) return;
    const paths = new Set<string>();
    visible.current = paths;
    const observer = new IntersectionObserver((changes) => {
      if (visible.current !== paths) return;
      for (const change of changes) {
        const filePath = (change.target as HTMLElement).dataset.gitSizePath!;
        if (change.isIntersecting) paths.add(filePath);
        else paths.delete(filePath);
      }
      setObservedEntries(entries);
    });
    const rows = list.querySelectorAll('[data-git-size-path]');
    rows.forEach((row) => observer.observe(row));
    return () => {
      observer.disconnect();
      if (visible.current === paths) visible.current = new Set();
    };
  }, [resourceId, entries, canObserve]);

  const cacheKey = projectFileKeys.blobSizes(resourceId ?? '');
  const { data: sizes } = useQuery<GitFileSizes>({ queryKey: cacheKey, queryFn: skipToken }, teamQueryClient);
  useQuery({
    queryKey: projectFileKeys.fetchBlobSizes(resourceId ?? '', path, listingUpdatedAt),
    enabled: resourceId !== null && (!canObserve || observedEntries === entries)
      && entries.some((file) => file.blob_oid && sizes?.[file.blob_oid] === undefined),
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const deadline = performance.now() + GIT_SIZE_LOOKUP_BUDGET_MS;
      let remaining = entries.filter((entry) => entry.blob_oid);
      while (remaining.length && !signal.aborted && performance.now() < deadline) {
        const cached = teamQueryClient.getQueryData<GitFileSizes>(cacheKey);
        remaining = remaining.filter((entry) => cached?.[entry.blob_oid!] === undefined);
        // 每批结束后重新看视口，滚动时先补新露出来的行。
        const shown = remaining.filter((entry) => visible.current.has(entry.path));
        const next = shown.length ? shown : remaining;
        const paths = next.slice(0, GIT_SIZE_BATCH).map((entry) => entry.path);
        if (!paths.length) break;
        const sent = new Set(paths);
        remaining = remaining.filter((entry) => !sent.has(entry.path));
        const result = await teamApi.post<{ sizes: GitFileSizes }>(
          `/team/v1/project-resources/${resourceId}/git/sizes`, { paths },
        );
        if (!Object.keys(result.sizes).length) break;
        if (!signal.aborted) {
          teamQueryClient.setQueryData<GitFileSizes>(cacheKey, (previous) => ({ ...previous, ...result.sizes }));
        }
      }
      return null;
    },
  }, teamQueryClient);
  return { sizes, listRef };
}

export function ProjectFilesPage() {
  const { t } = useTranslation('teamProjects');
  const common = useTranslation().t;
  const spaceId = useTeamSpaceId();
  const projectId = useParams<{ projectId: string }>().projectId ?? '';
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const confirm = useOptionalConfirmDialog();
  const { actors } = useSpaceActors(spaceId);
  const project = useQuery(projectDetailOptions(spaceId, projectId), teamQueryClient).data;
  const resources = useQuery(projectResourcesOptions(spaceId, projectId), teamQueryClient).data ?? NO_RESOURCES;
  const resource = resources.find((r) => r.id === params.get('resource')) ?? resources.find(isShared) ?? resources[0];
  const path = params.get('path') ?? '';
  const kind = resource?.kind === 'ssh' ? 'ssh' : resource && isShared(resource) ? 'shared' : 'git';
  const shared = kind === 'shared';
  const ssh = kind === 'ssh';
  const browsable = !!resource && (shared || ssh || isGit(resource));
  const listing = useQuery(
    {
      queryKey: projectFileKeys.list(resource?.id ?? '', path),
      queryFn: () =>
        teamApi.get<{ entries: FileEntry[] }>(
          `/team/v1/project-resources/${resource!.id}/${shared ? 'files' : `${kind}/tree`}?path=${encodeURIComponent(path)}`,
        ),
      enabled: browsable,
    },
    teamQueryClient,
  );
  const listedEntries = listing.data?.entries ?? NO_ENTRIES;
  const gitResourceId = browsable && kind === 'git' ? resource!.id : null;
  const { sizes: gitSizes, listRef } = useGitFileSizes(gitResourceId, path, listing.dataUpdatedAt, listedEntries);
  const entries = useMemo(() => gitSizes ? listedEntries.map((entry) => (
    entry.blob_oid && gitSizes[entry.blob_oid] !== undefined
      ? { ...entry, size_bytes: gitSizes[entry.blob_oid] }
      : entry
  )) : listedEntries, [listedEntries, gitSizes]);
  const files = useMemo(() => entries.filter((e) => e.kind === 'file'), [entries]);
  const [preview, setPreview] = useState<number | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'folder' | 'rename' | 'history' | 'deleted'; entry?: FileEntry } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const downloadController = useRef<AbortController | null>(null);
  const [transfer, setTransfer] = useState<{ phase: 'preparing' | 'downloading' | 'packing'; bytes: number; total: number } | null>(null);
  useEffect(() => () => downloadController.current?.abort(), []);


  const refresh = () => {
    if (resource) void refreshTeamQueries({ queryKey: projectFileKeys.all(resource.id) });
  };

  const go = (next: { resource?: string; path?: string }) => {
    const p = new URLSearchParams(params);
    if (next.resource !== undefined) {
      p.set('resource', next.resource);
      p.delete('path');
    }
    if (next.path !== undefined) {
      if (next.path) p.set('path', next.path);
      else p.delete('path');
    }
    setPreview(null);
    setParams(p, { replace: true });
  };

  const errorMessage = (error: unknown) => {
    const { code, message } = decodeTeamError(error);
    switch (code) {
      case 'team_project_file_too_large':
      case 'team_project_files_quota':
      case 'team_project_archive_too_large':
      case 'team_project_archive_name_invalid':
      case 'team_project_file_changed':
      case 'team_ssh_machine_forbidden':
      case 'team_project_ssh_no_login':
      case 'team_project_ssh_file_too_large':
      case 'team_project_ssh_host_key_changed':
        return t(`files.error.${code}`);
      default:
        return ssh ? t('files.error.team_project_ssh_unavailable') : message;
    }
  };
  const fail = (error: unknown) => toast.error(errorMessage(error));
  const upload = async (paths: string[]) => {
    if (!resource || !paths.length) return;
    setBusy(true);
    try {
      const { uploaded, skippedDirs } = await teamApi.uploadToSharedFolder(resource.id, path, paths);
      toast.success(t('files.uploaded', { count: uploaded }));
      if (skippedDirs.length) toast.info(t('files.skippedDirs', { dirs: skippedDirs.slice(0, 3).join('、') }));
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const pickFiles = async () => {
    const picked = await window.electronAPI.dialog.showOpenFile({ multiSelections: true });
    await upload(picked.paths ?? (picked.path ? [picked.path] : []));
  };
  const pickFolder = async () => {
    const picked = await window.electronAPI.showOpenDirectoryDialog();
    if (!picked.canceled && picked.path) await upload([picked.path]);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (!shared) return;
    void upload([...e.dataTransfer.files].map((f) => window.electronAPI.getFilePath(f)).filter(Boolean));
  };

  const download = (entry: FileEntry) => {
    if (!resource || downloadController.current) return;
    const url = entry.kind === 'dir'
      ? `/team/v1/project-resources/${resource.id}/${shared ? 'files' : kind}/archive?path=${encodeURIComponent(entry.path)}`
      : projectFileUrl(resource.id, kind, entry.path);
    const filename = entry.kind === 'dir' ? `${entry.name}.zip` : entry.name;
    if (shared) {
      void teamApi.saveProjectFile(url, filename).then((saved) => saved && toast.success(t('files.downloaded')), fail);
      return;
    }
    const controller = new AbortController();
    downloadController.current = controller;
    void teamApi.saveProjectFile(url, filename, {
      signal: controller.signal,
      onProgress: (progress) => setTransfer({ phase: progress.phase, bytes: progress.completedBytes, total: progress.totalBytes }),
    }).then((saved) => saved && toast.success(t('files.downloaded')), fail).finally(() => {
      downloadController.current = null;
      setTransfer(null);
    });
  };
  const remove = async (entry: FileEntry) => {
    if (!resource) return;
    const ok = confirm
      ? await confirm.confirm({
          title: t('files.deleteTitle', { name: entry.name }),
          description: t('files.deleteDesc'),
          confirmText: t('files.delete'),
          confirmVariant: 'destructive',
        })
      : true;
    if (!ok) return;
    await teamApi.del(`/team/v1/project-resources/${resource.id}/files?path=${encodeURIComponent(entry.path)}`).catch(fail);
    refresh();
  };

  const crumbs = path ? path.split('/') : [];
  const who = (e: { updated_by_type?: string; updated_by_id?: string; actor_type?: string; actor_id?: string }) => {
    const type = e.updated_by_type ?? e.actor_type ?? '';
    if (type === 'system') return t('files.system');
    return actorName(actors, type, e.updated_by_id ?? e.actor_id ?? null) || '—';
  };
  const when = (at?: string) => (at ? formatRelative(new Date(at).getTime(), Date.now(), common) : '');
  const current = preview !== null ? files[preview] : undefined;

  const breadcrumb = (
    <TeamBreadcrumb
      segments={[
        { label: t('page.title'), to: teamPath(spaceId, 'projects') },
        { label: project?.title ?? '…', to: teamPath(spaceId, `projects/${projectId}`), truncate: project?.title },
      ]}
      leaf={t('files.title')}
    />
  );

  return (
    <TeamPage
      title={breadcrumb}
      actions={
        shared ? (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" size="sm" compact loading={busy}>
                  <Upload size={14} /> {t('files.upload')} <ChevronDown size={12} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void pickFiles()}>
                  <File size={14} /> {t('files.uploadFiles')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void pickFolder()}>
                  <Folder size={14} /> {t('files.uploadFolder')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant="secondary" size="sm" compact onClick={() => setDialog({ kind: 'folder' })}>
              <FolderPlus size={14} /> {t('files.newFolder')}
            </Button>
            <Button variant="secondary" tone="quiet" size="sm" compact onClick={() => setDialog({ kind: 'deleted' })}>
              <Undo2 size={14} /> {t('files.recentlyDeleted')}
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 p-6">
        <div className="flex flex-wrap items-center gap-2">
          {resources.length > 1 && resource && (
            <SelectField
              className="w-60"
              ariaLabel={t('files.resource')}
              value={resource.id}
              onValueChange={(id) => go({ resource: id })}
              options={resources.map((r) => ({ value: r.id, label: resourceTitle(r) || resourceSummary(r, t).kind }))}
            />
          )}
          <nav aria-label={t('files.path')} className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
            <button type="button" className="font-medium hover:underline" onClick={() => go({ path: '' })}>
              {resource ? resourceTitle(resource) || resourceSummary(resource, t).kind : t('files.title')}
            </button>
            {crumbs.map((part, i) => (
              <span key={i} className="flex items-center gap-1">
                <span className="text-[var(--text-tertiary)]">›</span>
                <button type="button" className="hover:underline" onClick={() => go({ path: crumbs.slice(0, i + 1).join('/') })}>
                  {part}
                </button>
              </span>
            ))}
          </nav>
        </div>

        {transfer && (
          <div role="status" className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
            <span>
              {transfer.phase === 'packing' ? t('files.downloadPacking') : t('files.downloading')}
              {transfer.phase === 'downloading' && ` ${formatBytes(transfer.bytes)}${transfer.total ? ` / ${formatBytes(transfer.total)}` : ''}`}
            </span>
            <Button variant="secondary" tone="quiet" size="xs" onClick={() => downloadController.current?.abort()}>
              {t('action.cancel')}
            </Button>
          </div>
        )}
        {!resource && <p className="text-sm text-[var(--text-secondary)]">{t('files.noResources')}</p>}
        {resource && !browsable && (
          <p className="text-sm text-[var(--text-secondary)]" data-testid="files-unbrowsable">
            {t('files.notBrowsable', { detail: resourceSummary(resource, t).detail })}
          </p>
        )}
        {resource && browsable && listing.error && (
          decodeTeamError(listing.error).code === 'team_project_git_unbrowsable' ? (
            <p className="text-sm text-[var(--text-secondary)]" data-testid="files-unbrowsable">
              {t('files.gitUnbrowsable', { detail: resourceSummary(resource, t).detail })}
            </p>
          ) : (
            <LoadFailed message={errorMessage(listing.error)} onRetry={() => void listing.refetch()} />
          )
        )}

        {resource && browsable && !listing.error && (
          <div
            className={cn(
              'overflow-hidden rounded-xl border border-[var(--border-default)]',
              dragging && 'ring-2 ring-[var(--focus-ring)]',
            )}
            ref={listRef}
            data-testid="project-files"
            onDragOver={(e) => {
              if (!shared) return;
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            <div className={cn(ROW, 'h-9 border-b border-[var(--border-default)] text-xs text-[var(--text-secondary)]')}>
              <span>{t('files.name')}</span>
              <span>{t('files.size')}</span>
              <span>{t('files.updatedBy')}</span>
              <span>{t('files.updatedAt')}</span>
              <span />
            </div>
            {path && (
              <button type="button" className={cn(ROW, 'h-10 w-full text-left text-sm hover:bg-[var(--surface-hover)]')}
                onClick={() => go({ path: crumbs.slice(0, -1).join('/') })}>
                <span className="flex items-center gap-2 text-[var(--text-secondary)]"><ArrowLeft size={14} /> {t('files.up')}</span>
              </button>
            )}
            {listing.isLoading && entries.length === 0 && <SkeletonRows rows={5} />}
            {!listing.isLoading && entries.length === 0 && (
              <p className="px-3 py-10 text-center text-sm text-[var(--text-secondary)]">{shared ? t('files.emptyShared') : t('files.empty')}</p>
            )}
            {entries.map((entry) => (
              <div key={entry.path} className={cn(ROW, 'h-10 text-sm hover:bg-[var(--surface-hover)]')} data-testid="project-file"
                data-git-size-path={entry.blob_oid ? entry.path : undefined}>
                <button
                  type="button"
                  className="flex min-w-0 items-center gap-2 text-left"
                  onClick={() => (entry.kind === 'dir' ? go({ path: entry.path }) : setPreview(files.indexOf(entry)))}
                >
                  {entry.kind === 'dir' ? <Folder size={15} className="shrink-0 text-[var(--text-secondary)]" /> : <File size={15} className="shrink-0 text-[var(--text-secondary)]" />}
                  <span className="truncate" title={entry.name}>{entry.name}</span>
                  {entry.conflict_of && (
                    <span className="shrink-0 rounded-full bg-[var(--warning-bg-soft)] px-1.5 text-[11px] text-[var(--warning-fg)]"
                      title={t('files.conflictCopyHint', { of: entry.conflict_of, who: who(entry) })}>
                      {t('files.conflictCopy')}
                    </span>
                  )}
                </button>
                <span className="text-xs text-[var(--text-secondary)]">
                  {entry.kind === 'dir'
                    ? (entry.item_count !== undefined ? t('files.items', { count: entry.item_count }) : '')
                    : (entry.size_bytes === undefined ? '—' : formatBytes(entry.size_bytes))}
                </span>
                <span className="min-w-0 truncate text-xs text-[var(--text-secondary)]">
                  {shared && entry.kind === 'file' && who(entry)}
                  {entry.issue_id && (
                    <button type="button" className="ml-1 hover:underline" onClick={() => navigate(teamPath(spaceId, `issues/${entry.issue_id}`))}>
                      {t('files.inIssue')}
                    </button>
                  )}
                </span>
                <span className="text-xs text-[var(--text-secondary)]">{when(entry.updated_at)}</span>
                {shared ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('files.actions', { name: entry.name })}>
                        <span aria-hidden="true" className="text-base leading-none">…</span>
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => download(entry)}>
                        <Download size={14} /> {entry.kind === 'dir' ? t('files.downloadZip') : t('files.download')}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setDialog({ kind: 'rename', entry })}>
                        <Pencil size={14} /> {t('files.rename')}
                      </DropdownMenuItem>
                      {entry.kind === 'file' && (
                        <DropdownMenuItem onSelect={() => setDialog({ kind: 'history', entry })}>
                          <History size={14} /> {t('files.history')}
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="danger" onSelect={() => void remove(entry)}>
                        <Trash2 size={14} /> {t('files.delete')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <Button
                    size="xs" variant="secondary" tone="quiet" compact
                    aria-label={t(entry.kind === 'dir' ? 'files.downloadZip' : 'files.download')}
                    title={t(entry.kind === 'dir' ? 'files.downloadZip' : 'files.download')}
                    onClick={() => download(entry)}
                  >
                    <Download size={14} />
                  </Button>
                )}
              </div>
            ))}
            {shared && <p className="border-t border-[var(--border-default)] px-3 py-2 text-xs text-[var(--text-secondary)]">{t('files.dropHint')}</p>}
          </div>
        )}
      </div>

      {current && resource && (
        <AttachmentPreviewLayer
          file={{ blob_id: '', url: projectFileUrl(resource.id, kind, current.path), filename: current.name, content_type: '', size_bytes: current.size_bytes ?? 0 }}
          onClose={() => setPreview(null)}
          sequence={{
            index: preview!,
            total: files.length,
            onPrev: preview! > 0 ? () => setPreview(preview! - 1) : undefined,
            onNext: preview! < files.length - 1 ? () => setPreview(preview! + 1) : undefined,
          }}
        />
      )}
      {resource && dialog?.kind === 'folder' && (
        <NameDialog title={t('files.newFolder')} initial="" onClose={() => setDialog(null)}
          onSubmit={(name) => teamApi.post(`/team/v1/project-resources/${resource.id}/files/folders`, { path: path ? `${path}/${name}` : name }).then(refresh)} />
      )}
      {resource && dialog?.kind === 'rename' && dialog.entry && (
        <NameDialog title={t('files.rename')} initial={dialog.entry.name} onClose={() => setDialog(null)}
          onSubmit={(name) => {
            const parent = dialog.entry!.path.split('/').slice(0, -1).join('/');
            return teamApi.post(`/team/v1/project-resources/${resource.id}/files/move`, { from: dialog.entry!.path, to: parent ? `${parent}/${name}` : name }).then(refresh);
          }} />
      )}
      {resource && (dialog?.kind === 'history' || dialog?.kind === 'deleted') && (
        <VersionsDialog resourceId={resource.id} entry={dialog.entry} who={who} when={when} onClose={() => setDialog(null)} onRestored={refresh} />
      )}
    </TeamPage>
  );
}

function NameDialog({ title, initial, onClose, onSubmit }: { title: string; initial: string; onClose: () => void; onSubmit: (name: string) => Promise<unknown> }) {
  const { t } = useTranslation('teamProjects');
  const [name, setName] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const valid = !!name.trim() && !/[\\/]/.test(name);
  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      await onSubmit(name.trim());
      onClose();
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ProjectDialog open onOpenChange={(open) => !open && onClose()} title={title}>
      <Field label={t('files.name')} error={error || (name && !valid ? t('files.badName') : undefined)}>
        <Input value={name} onChange={(v) => { setName(v); setError(''); }} size="md" ariaLabel={t('files.name')}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && void submit()} />
      </Field>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onClose}>{t('action.cancel')}</Button>
        <Button variant="primary" size="sm" disabled={!valid || busy} loading={busy} onClick={() => void submit()}>{t('action.save')}</Button>
      </div>
    </ProjectDialog>
  );
}

/** 一个文件的历史（entry 给了），或「最近删除」（没给）：每版能下载，能恢复成当前内容。 */
function VersionsDialog({ resourceId, entry, who, when, onClose, onRestored }: {
  resourceId: string;
  entry?: FileEntry;
  who: (v: FileVersion) => string;
  when: (at?: string) => string;
  onClose: () => void;
  onRestored: () => void;
}) {
  const { t } = useTranslation('teamProjects');
  const url = entry
    ? `/team/v1/project-resources/${resourceId}/files/history?path=${encodeURIComponent(entry.path)}`
    : `/team/v1/project-resources/${resourceId}/files/deleted`;
  const versions = useQuery({ queryKey: ['project-files', resourceId, 'versions', url], queryFn: () => teamApi.get<FileVersion[]>(url) }, teamQueryClient);
  const restore = async (v: FileVersion) => {
    await teamApi.post(`/team/v1/project-resources/${resourceId}/files/restore`, { version_id: v.id }).then(
      () => toast.success(t('files.restored', { name: v.path })),
      (e) => toast.error(decodeTeamError(e).message),
    );
    onRestored();
    onClose();
  };
  const rows = (versions.data ?? []).filter((v) => v.action !== 'delete' && v.action !== 'moved');
  return (
    <ProjectDialog open onOpenChange={(open) => !open && onClose()} title={entry ? t('files.historyOf', { name: entry.name }) : t('files.recentlyDeleted')} width={560}>
      {versions.isSuccess && rows.length === 0 && <p className="py-6 text-center text-sm text-[var(--text-secondary)]">{t('files.noVersions')}</p>}
      <ul className="max-h-[60vh] divide-y divide-[var(--border-default)] overflow-y-auto" data-testid="file-versions">
        {rows.map((v, i) => (
          <li key={v.id} className="flex items-center gap-3 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <div className="truncate">{entry ? t(`files.action.${v.action}`) : v.path}</div>
              <div className="text-xs text-[var(--text-secondary)]">
                {who(v)} · {when(v.deleted_at ?? v.created_at)} · {formatBytes(v.size_bytes)}
              </div>
            </div>
            <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('files.download')}
              onClick={() => void teamApi.saveProjectFile(projectFileUrl(resourceId, 'shared', '', v.id), v.path.split('/').pop() ?? 'file')}>
              <Download size={14} />
            </Button>
            {(!entry || i > 0) && (
              <Button size="xs" variant="secondary" compact onClick={() => void restore(v)}>{t('files.restore')}</Button>
            )}
          </li>
        ))}
      </ul>
    </ProjectDialog>
  );
}
