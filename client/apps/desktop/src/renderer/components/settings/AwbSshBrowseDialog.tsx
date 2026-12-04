/**
 * Browse a registered AWB SSH host and add the current directory as a project.
 *
 * Interaction matches ZCode's DirectoryBrowser: the list is directories only,
 * a click enters a folder, and the primary button adds the current path.
 * Listing goes through AWB `ssh_fs_list` / `ssh_fs_stat` / `ssh_project_add`,
 * not Cindy's desktop SSH pool.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { Folder, FolderSymlink, Loader2, RotateCw, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { SelectField } from '@/components/ui/select';

import {
  alreadyAdded,
  filterBrowsableEntries,
  normalizeProjectDir,
  parentOf,
  parseSshListResult,
  type AwbSshBrowseEntry,
  type AwbSshBrowseHost,
} from './awbSshBrowse';

interface Props {
  open: boolean;
  host: AwbSshBrowseHost | null;
  /** 多主机入口(如新会话下拉「添加远程项目」):传了就在标题下渲染主机下拉。 */
  hosts?: AwbSshBrowseHost[];
  onOpenChange: (open: boolean) => void;
  onAdded?: () => Promise<void> | void;
  /** Directory-only use in a form, with its own connection credentials. */
  picker?: {
    title: string;
    hint: string;
    confirmLabel: string;
    initialPath: string;
    list: (path: string) => Promise<unknown>;
    select: (path: string) => void;
  };
  /** `ssh_project_add` 成功后的回调,带 (hostId, dir) 供调用方绑草稿等。 */
  onProjectAdded?: (hostId: string, dir: string) => void | Promise<void>;
}

const HOST_SELECT_ID = 'awb-ssh-browse-host';

async function rpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const res = await window.electronAPI.awb.rpc(method, params);
  return (res as { result?: unknown }).result;
}

function errorMessage(err: unknown): string {
  return String(err instanceof Error ? err.message : err);
}

export function AwbSshBrowseDialog({
  open,
  host,
  hosts,
  onOpenChange,
  onAdded,
  onProjectAdded,
  picker,
}: Props) {
  const { t } = useTranslation();
  const pathInputRef = useRef<HTMLInputElement>(null);
  const requestSeqRef = useRef(0);

  const [path, setPath] = useState('');
  const [listedPath, setListedPath] = useState('');
  const [rawEntries, setRawEntries] = useState<Array<{ name?: unknown; type?: unknown }>>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  // 多主机模式下当前浏览的主机 id;单主机(设置页按行)恒等于 host.id。
  const [selectedHostId, setSelectedHostId] = useState<string>(host?.id ?? '');

  const hostList = hosts && hosts.length > 0 ? hosts : host ? [host] : [];
  // 没选主机就是没选 —— 不要兜底成第一台,否则界面显示着某台主机、内部却还停在
  // 「未选」态,浏览区永远不发列目录请求。
  const activeHost = hostList.find((h) => h.id === selectedHostId) ?? null;
  const hostId = activeHost?.id ?? '';
  const existingDirs = activeHost?.projects.map((project) => project.dir) ?? [];
  const entries = listedPath
    ? filterBrowsableEntries(rawEntries, listedPath, showHidden)
    : [];
  const parent = listedPath ? parentOf(listedPath) : null;

  // 主机必须是入参,不能读渲染闭包里的 hostId:打开弹窗那一次渲染里 selectedHostId
  // 还是旧值(空串),用闭包的 hostId 会在 `if (!hostId) return` 处静默吞掉请求,而
  // effect 的依赖 [open, host?.id] 不会再变,于是永远不发列目录 —— 表现为「打开后
  // 目录是空的,点了刷新才出来」。
  const listDir = useCallback(
    async (targetHostId: string, targetPath: string) => {
      if (!targetHostId) return;
      const mySeq = ++requestSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const raw = picker ? await picker.list(targetPath) : await rpc('ssh_fs_list', { host: targetHostId, path: targetPath });
        if (mySeq !== requestSeqRef.current) return;
        const parsed = parseSshListResult(raw, targetPath);
        const resolved = normalizeProjectDir(parsed.path) || '/';
        setListedPath(resolved);
        setPath(resolved);
        setRawEntries(parsed.entries);
      } catch (err) {
        if (mySeq !== requestSeqRef.current) return;
        setRawEntries([]);
        setError(errorMessage(err) || t('settings.remoteControl.awbHosts.browseDialog.listFailed'));
      } finally {
        if (mySeq === requestSeqRef.current) setLoading(false);
      }
    },
    [picker, t],
  );

  // 打开时同步到初始主机。多台主机的新会话入口(hosts, host=null)先停在「选择主机」态,
  // 避免用户以为在默认那台上操作;只有一台时没有可选的余地,直接选中并列目录。
  // 设置页按行传入 host 也是明确语境,直接进该台目录。
  useEffect(() => {
    if (!open) return;
    const pickHost = hosts && hosts.length > 1 && !host;
    const initialId = !pickHost ? (host?.id ?? hostList[0]?.id ?? '') : '';
    setSelectedHostId(initialId);
    requestSeqRef.current += 1;
    setPath(picker?.initialPath || '');
    setListedPath('');
    setRawEntries([]);
    setError(null);
    setShowHidden(false);
    setBusy(false);
    if (initialId) void listDir(initialId, picker?.initialPath || '~');
    // 只在 open / 外部 host / hostList 首项变化时重列;切主机走 handleHostChange。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, host?.id]);

  const handleHostChange = (nextId: string) => {
    if (nextId === selectedHostId) return;
    setSelectedHostId(nextId);
    requestSeqRef.current += 1;
    setPath('');
    setListedPath('');
    setRawEntries([]);
    setError(null);
    setBusy(false);
    if (nextId) void listDir(nextId, '~');
  };

  const enter = useCallback(
    (next: string) => {
      const target = next.trim();
      if (!target) return;
      void listDir(hostId, target);
    },
    [hostId, listDir],
  );

  const addProject = useCallback(async () => {
    if (!hostId) return;
    if (picker) {
      if (listedPath && path === listedPath && !error) {
        picker.select(listedPath);
        onOpenChange(false);
      }
      return;
    }
    const target = normalizeProjectDir(path);
    if (!target) {
      setError(t('settings.remoteControl.awbHosts.browseDialog.pathEmpty'));
      return;
    }
    if (alreadyAdded(existingDirs, target)) {
      setError(t('settings.remoteControl.awbHosts.browseDialog.alreadyAdded', { path: target }));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const stat = (await rpc('ssh_fs_stat', { host: hostId, path: target })) as {
        type?: string;
        path?: string;
      } | null;
      const resolved = normalizeProjectDir(String(stat?.path || target)) || target;
      if (stat?.type !== 'dir') {
        setError(t('settings.remoteControl.awbHosts.projects.notADirectory', { path: resolved }));
        return;
      }
      await rpc('ssh_project_add', { host: hostId, dir: resolved });
      toast.success(t('settings.remoteControl.awbHosts.browseDialog.added'));
      await onAdded?.();
      await onProjectAdded?.(hostId, resolved);
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [existingDirs, hostId, onAdded, onOpenChange, onProjectAdded, path, t, picker, listedPath, error]);

  const hostLabel = activeHost
    ? `${activeHost.user}@${activeHost.host}:${activeHost.port}`
    : '';

  const cannotConfirm = busy || loading || !hostId || !path.trim() || Boolean(picker && (path !== listedPath || error));

  return (
    <Dialog.Root open={open} onOpenChange={busy ? undefined : onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={cn('modal-scrim fixed inset-0', picker ? 'z-[10001]' : 'z-50')} />
        <Dialog.Content
          className={cn('modal-panel fixed left-1/2 top-1/2 flex w-[560px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col', picker ? 'z-[10001]' : 'z-50')}
          style={{ maxHeight: '88vh' }}
          onEscapeKeyDown={busy ? (e) => e.preventDefault() : undefined}
          onInteractOutside={(e) => e.preventDefault()}
          onOpenAutoFocus={(e) => {
            const hostSelect = document.getElementById(HOST_SELECT_ID);
            if (hostSelect) {
              e.preventDefault();
              hostSelect.focus();
            } else if (pathInputRef.current) {
              e.preventDefault();
              pathInputRef.current.focus();
            }
          }}
        >
          <div
            className="flex flex-col gap-1 px-5 py-4"
            style={{ borderBottom: '1px solid var(--border-default, #d4d4d4)' }}
          >
            <div className="flex items-center justify-between">
              <Dialog.Title
                className="text-15 font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                {picker?.title ?? t('settings.remoteControl.awbHosts.browseDialog.title')}
                {activeHost ? ` · ${activeHost.id}` : ''}
              </Dialog.Title>
              <Dialog.Close asChild disabled={busy}>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t('settings.remoteControl.awbHosts.browseDialog.cancel')}
                  className="flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-[var(--surface-chip)] disabled:opacity-40"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <X size={16} />
                </button>
              </Dialog.Close>
            </div>
            <p className="text-12" style={{ color: 'var(--text-tertiary)' }}>
              {picker?.hint ?? t('newChat.addRemoteProject.hint')}
            </p>
          </div>

          <div className="flex flex-col gap-3 px-5 py-4">
            {/* 主机选择 —— 对齐原版目标选择器:label + 全宽下拉;hosts 入口(新会话)
                一律先选主机(单台也要选),设置页按行传入 host 时直接显示该主机。 */}
            {hosts && hosts.length > 0 && !host ? (
              <label className="flex flex-col gap-1">
                <span
                  className="text-12 font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('newChat.addRemoteProject.host')}
                </span>
                <SelectField
                  id={HOST_SELECT_ID}
                  value={activeHost?.id ?? ''}
                  onValueChange={handleHostChange}
                  disabled={busy}
                  ariaLabel={t('newChat.addRemoteProject.host')}
                  placeholder={t('newChat.addRemoteProject.selectTargetPlaceholder')}
                  className="w-full"
                  options={hostList.map((h) => ({
                    value: h.id,
                    label: h.id,
                    group: t('newChat.addRemoteProject.sourceGroupSsh'),
                  }))}
                />
              </label>
            ) : hostLabel ? (
              <p className="text-12" style={{ color: 'var(--text-tertiary)' }}>
                {hostLabel}
              </p>
            ) : null}

            {!hostId ? (
              <div
                className="flex min-h-[180px] items-center justify-center rounded-lg border px-4 py-10 text-12"
                style={{ borderColor: 'var(--border-default)', color: 'var(--text-tertiary)' }}
              >
                {t('settings.remoteControl.awbHosts.browseDialog.pickHostFirst')}
              </div>
            ) : (
            <>
            <div className="flex items-center gap-1.5">
              <input
                ref={pathInputRef}
                type="text"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    enter(path);
                  }
                }}
                disabled={busy}
                spellCheck={false}
                placeholder={t('settings.remoteControl.awbHosts.browseDialog.pathPlaceholder')}
                className="min-w-0 flex-1 h-9 rounded-lg border bg-transparent px-2 text-13 outline-none"
                style={{
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-primary)',
                  fontFamily: 'var(--app-font-code, var(--app-font-code-default))',
                }}
              />
              <button
                type="button"
                onClick={() => enter(path)}
                disabled={busy || loading || !path.trim()}
                className={cn(
                  'flex h-9 shrink-0 items-center rounded-lg border px-3 text-13',
                  (busy || loading || !path.trim()) && 'cursor-not-allowed opacity-60',
                )}
                style={{ borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
              >
                {t('settings.remoteControl.awbHosts.browseDialog.go')}
              </button>
              <button
                type="button"
                onClick={() => enter(listedPath || path || '~')}
                disabled={busy || loading}
                title={t('settings.remoteControl.awbHosts.browseDialog.refresh')}
                aria-label={t('settings.remoteControl.awbHosts.browseDialog.refresh')}
                className={cn(
                  'flex h-9 w-9 items-center justify-center rounded-lg border',
                  (busy || loading) && 'cursor-not-allowed opacity-60',
                )}
                style={{ borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
              >
                {loading ? <Loader2 size={14} className="animate-spin" /> : <RotateCw size={14} />}
              </button>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowHidden((value) => !value)}
                className="text-12"
                style={{ color: 'var(--text-secondary)' }}
              >
                {showHidden
                  ? t('settings.remoteControl.awbHosts.browseDialog.hideHidden')
                  : t('settings.remoteControl.awbHosts.browseDialog.showHidden')}
              </button>
            </div>

            {error ? (
              <p className="text-12" style={{ color: 'var(--text-danger, #c2410c)' }}>
                {error}
              </p>
            ) : null}

            <div
              className="max-h-[320px] min-h-[180px] overflow-y-auto rounded-lg border"
              style={{ borderColor: 'var(--border-default)' }}
            >
              {loading && entries.length === 0 ? (
                <div
                  className="flex items-center justify-center gap-2 py-10 text-12"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  <Loader2 size={14} className="animate-spin" />
                  {t('settings.remoteControl.awbHosts.browseDialog.loading')}
                </div>
              ) : (
                <>
                  {parent ? (
                    <button
                      type="button"
                      onClick={() => enter(parent)}
                      disabled={busy || loading}
                      className={cn(
                        'flex w-full items-center gap-2 px-3 py-2 text-left text-13 hover:bg-[var(--surface-chip)]',
                        (busy || loading) && 'cursor-not-allowed opacity-60',
                      )}
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <Folder size={14} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                      ..
                    </button>
                  ) : null}
                  {entries.length === 0 ? (
                    <div className="text-12 py-8 text-center" style={{ color: 'var(--text-tertiary)' }}>
                      {t('settings.remoteControl.awbHosts.browseDialog.empty')}
                    </div>
                  ) : (
                    entries.map((entry: AwbSshBrowseEntry) => (
                      <button
                        key={entry.childPath}
                        type="button"
                        onClick={() => enter(entry.childPath)}
                        disabled={busy || loading}
                        title={entry.childPath}
                        className={cn(
                          'flex w-full items-center gap-2 px-3 py-2 text-left text-13 hover:bg-[var(--surface-chip)]',
                          (busy || loading) && 'cursor-not-allowed opacity-60',
                        )}
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {entry.kind === 'symlink' ? (
                          <FolderSymlink size={14} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                        ) : (
                          <Folder size={14} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                        )}
                        <span className="truncate">{entry.name}</span>
                      </button>
                    ))
                  )}
                </>
              )}
            </div>

            </>
            )}
          </div>

          <div
            className="flex justify-end gap-2.5 px-5 py-3"
            style={{ borderTop: '1px solid var(--border-default)' }}
          >
            <Dialog.Close asChild disabled={busy}>
              <button
                type="button"
                disabled={busy}
                className={cn(
                  'inline-flex min-w-[96px] items-center justify-center rounded-full px-6 py-2.5 text-13 font-medium',
                  'border bg-transparent',
                  'border-[var(--confirm-btn-secondary-border)] text-[var(--confirm-btn-secondary-text)]',
                  'disabled:opacity-40',
                )}
              >
                {t('settings.remoteControl.awbHosts.browseDialog.cancel')}
              </button>
            </Dialog.Close>
            <button
              type="button"
              onClick={() => void addProject()}
              disabled={cannotConfirm}
              className={cn(
                'inline-flex min-w-[96px] items-center justify-center gap-1 rounded-full px-6 py-2.5 text-13 font-medium',
                'bg-[var(--confirm-btn-primary-bg)] text-[var(--confirm-btn-primary-text)]',
                cannotConfirm &&
                  'cursor-not-allowed opacity-60 hover:bg-[var(--confirm-btn-primary-bg)]',
              )}
            >
              {busy ? <Loader2 size={12} className="animate-spin" /> : null}
              {picker?.confirmLabel ?? t('settings.remoteControl.awbHosts.browseDialog.add')}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
