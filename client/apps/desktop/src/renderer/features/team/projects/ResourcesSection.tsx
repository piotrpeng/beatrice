/**
 * 项目详情右栏的资源区：一个资源一行（见 ResourceRow），添加、编辑、移除（照 Multica 点了直接移除、不确认，提示「已移除资源」）。
 * 共享文件夹和 Git 仓库点名称或悬停时的「浏览文件」进项目文件页并选中这个资源。移除共享文件夹会连同里面的文件一起删，先确认。
 * 某个资源导致运行在准备工作环境时失败（近似判断见 resourceFailure），图标变红、下面写「最近一次拉取失败：原因」和「编辑」；
 * 编辑对话框里把出问题的字段标红。给了 focus 就把那一行滚到可视区中间、描一圈边闪 2 秒（从「N 条任务运行失败」跳过来）。
 */
import { AlertCircle, Folder, FolderGit2, FolderOpen, GitBranch, GitCommitVertical, Pencil, Plus, Server, Trash2, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { revealBottom } from '../components/scrollFollow';
import { teamPath } from '../nav';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import type { TeamRun } from '../issues/types';
import { type ResourceInput, type TeamProjectResource, isGit, isShared, resourceFailure, resourceTitle, runErrorDetail } from './model';
import { ResourceDialog, resourceSummary } from './ResourceDialog';

export function ResourcesSection({
  spaceId,
  projectId,
  resources,
  failedRuns,
  focus,
  onEditFocused,
  canManageSsh,
  onChanged,
  onError,
}: {
  spaceId: string;
  projectId: string;
  resources: TeamProjectResource[];
  /** 能不能改 SSH 机器（见 canManageSshMachine）；不能的人，SSH 机器的编辑 / 移除只显示禁用和原因 */
  canManageSsh: boolean;
  /** 项目里各任务最近一次失败的运行 */
  failedRuns: TeamRun[];
  /** 要定位的资源；n 变了就再定位一次；edit 时直接打开它的编辑弹窗 */
  focus?: { id: string; n: number; edit?: boolean } | null;
  onEditFocused?: (request: number) => void;
  onChanged: () => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const canEdit = (res: TeamProjectResource) => res.kind !== 'ssh' || canManageSsh;
  const [editing, setEditing] = useState<TeamProjectResource | null>(null);
  const [adding, setAdding] = useState(false);
  const focusRef = useRef<HTMLLIElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  // 收起时被「N 条任务运行失败」点过来：先展开，等那张卡挂上再滚过去
  const scrollPending = useRef(false);
  useEffect(() => {
    if (!focus) return;
    const target = resources.find((r) => r.id === focus.id);
    if (focus.edit && target && canEdit(target)) {
      setEditing(target);
      onEditFocused?.(focus.n);
    }
    scrollPending.current = true;
    setOpen(true);
    setFlash(focus.id);
    const h = setTimeout(() => setFlash(null), 2000);
    return () => clearTimeout(h);
  }, [focus?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (scrollPending.current && focusRef.current) {
      scrollPending.current = false;
      focusRef.current.scrollIntoView?.({ block: 'center' });
    }
  });

  const save = async (input: ResourceInput) => {
    if (editing && editing.kind === input.kind) {
      await teamApi.patch(`/team/v1/project-resources/${editing.id}`, {
        ref: input.ref,
        label: input.label ?? '',
        ...(input.secret ? { secret: input.secret } : {}),
      });
    } else {
      // 服务端不让改 AWB / SSH：编辑时跨类就先加新的、再删旧的（加失败旧的还在）
      await teamApi.post(`/team/v1/projects/${projectId}/resources`, input);
      if (editing) {
        // 新的已经加上：删旧的失败也要刷新并关弹窗（再点保存会重复添加），只提示旧项要手动删
        await teamApi.del(`/team/v1/project-resources/${editing.id}`).catch(() => toast.error(t('resource.replaceDeleteFailed')));
      }
    }
    onChanged();
    if (!editing) revealBottom(() => list.current, undefined, true);
  };

  const [removing, setRemoving] = useState<string | null>(null);
  const remove = async (res: TeamProjectResource) => {
    if (removing) return;
    if (isShared(res) && confirm) {
      const ok = await confirm.confirm({
        title: t('resource.removeSharedTitle'),
        description: t('resource.removeSharedDesc'),
        confirmText: t('resource.remove'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
    }
    setRemoving(res.id);
    await teamApi
      .del(`/team/v1/project-resources/${res.id}`)
      .then(() => {
        toast.success(t('resource.removed'));
        onChanged();
      })
      .catch((e: Error) => onError(e.message))
      .finally(() => setRemoving(null));
  };

  return (
    <section>
      <SidebarSectionHeader
        title={t('resource.title')}
        open={open}
        onToggle={() => setOpen(!open)}
        actions={
          <Button variant="secondary" size="xs" compact onClick={() => setAdding(true)}>
            <Plus size={12} /> {t('resource.add')}
          </Button>
        }
      />
      {open && resources.length === 0 && <p className="pl-2 text-xs text-[var(--text-secondary)]">{t('resource.none')}</p>}
      <ul ref={list} className={cn('space-y-1 pl-2', !open && 'hidden')}>
        {resources.map((res) => {
          const failure = resourceFailure(res, failedRuns);
          const browsable = isShared(res) || isGit(res);
          const browse = () => navigate(teamPath(spaceId, `projects/${projectId}/files?resource=${res.id}`));
          const locked = !canEdit(res);
          return (
            <li
              key={res.id}
              ref={res.id === focus?.id ? focusRef : undefined}
              className={cn('group/res -mx-1.5 rounded-md px-1.5 py-1', flash === res.id && 'ring-2 ring-[color-mix(in_srgb,var(--error-fg)_45%,transparent)]')}
              data-testid="project-resource"
            >
              <ResourceRow
                res={res}
                failed={!!failure}
                onOpen={browsable ? browse : undefined}
                actions={
                  <>
                    {browsable && <RowAction label={t('resource.browse')} icon={FolderOpen} onClick={browse} />}
                    <RowAction label={t('resource.edit')} icon={Pencil} locked={locked} onClick={() => setEditing(res)} />
                    <RowAction label={t('resource.remove')} icon={Trash2} disabled={removing !== null} locked={locked} onClick={() => void remove(res)} />
                  </>
                }
              />
              {failure && (
                <div className="mt-0.5 flex items-start gap-1 pl-[22px] text-xs text-[var(--error-fg)]" data-testid="resource-failure">
                  <AlertCircle size={12} className="mt-0.5 shrink-0" />
                  <TeamTip text={failure.error}>
                    <span className="min-w-0 flex-1">{t('resource.lastFailure', { reason: runErrorDetail(failure.error, t) })}</span>
                  </TeamTip>
                  {!locked && (
                    <button type="button" className="shrink-0 font-medium hover:underline" onClick={() => setEditing(res)}>
                      {t('action.edit')}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <ResourceDialog open={adding} onOpenChange={setAdding} spaceId={spaceId} projectId={projectId} canManageSsh={canManageSsh} onSubmit={save} />
      <ResourceDialog
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        spaceId={spaceId}
        projectId={projectId}
        canManageSsh={canManageSsh}
        initial={editing ?? undefined}
        failure={editing ? resourceFailure(editing, failedRuns) : undefined}
        onSubmit={save}
      />
    </section>
  );
}

/**
 * 行尾的悬停操作（照 Multica：平时藏着，指到这一行或用键盘聚焦时出现）。
 * `locked`：没权限，按钮变灰、点了没反应，悬停提示换成原因（照 CreateIssueDialog 的 aria-disabled 做法，不用 disabled，免得指上去没有提示）。
 */
function RowAction({ label, icon: Icon, onClick, disabled, locked }: { label: string; icon: LucideIcon; onClick: () => void; disabled?: boolean; locked?: boolean }) {
  const { t } = useTranslation('teamProjects');
  return (
    <TeamTip text={locked ? t('resource.error.team_ssh_machine_forbidden') : label}>
      <button
        type="button"
        aria-label={label}
        aria-disabled={locked || undefined}
        disabled={disabled}
        className={cn(
          'rounded p-0.5 text-[var(--text-secondary)] opacity-0 transition-opacity hover:bg-[var(--surface-hover)] focus-visible:opacity-100 group-hover/res:opacity-100',
          locked && 'cursor-not-allowed opacity-40 hover:bg-transparent',
        )}
        onClick={locked ? undefined : onClick}
      >
        <Icon size={12} />
      </button>
    </TeamTip>
  );
}

const KIND_ICON: Record<'shared' | 'git' | 'svn' | 'ssh', LucideIcon> = { shared: Folder, git: FolderGit2, svn: GitCommitVertical, ssh: Server };

/**
 * 一个资源一行（照 Multica project-resources-section 的 ResourceRow）：类型图标 + 名称 + 悬停操作；
 * 第二行缩进到名称下，只写最要紧的一条（Git 的分支、SVN 的主机、SSH 的主机:目录，共享文件夹不写）；
 * 类型和完整地址在名称的悬停提示里。onOpen 给了名称就能点（进文件页）。项目详情和新建项目对话框共用。
 */
export function ResourceRow({ res, failed, onOpen, actions }: { res: ResourceInput; failed?: boolean; onOpen?: () => void; actions?: ReactNode }) {
  const { t } = useTranslation('teamProjects');
  const { kind, detail } = resourceSummary(res, t);
  const title = resourceTitle(res) || kind;
  const ref = res.ref as Record<string, string>;
  const Icon = KIND_ICON[res.kind === 'awb' ? (isShared(res) ? 'shared' : 'git') : res.kind];
  const sub = isGit(res) ? (
    <>
      <GitBranch size={12} className="shrink-0" />
      <span className="truncate">{ref.ref || t('resource.defaultBranch')}</span>
    </>
  ) : res.kind === 'svn' ? (
    <span className="truncate">{ref.host_label || ref.host_id}</span>
  ) : res.kind === 'ssh' ? (
    <span className="truncate font-mono">{detail}</span>
  ) : null;
  const tip = detail ? `${kind} · ${detail}` : kind;
  return (
    <>
      <div className="flex items-center gap-2 text-sm">
        <Icon size={14} className={cn('shrink-0', failed ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')} aria-hidden />
        {onOpen ? (
          <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" title={tip} onClick={onOpen}>
            {title}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate" title={tip}>
            {title}
          </span>
        )}
        {actions}
      </div>
      {sub && <div className="mt-0.5 flex min-w-0 items-center gap-1 pl-[22px] text-xs text-[var(--text-secondary)]">{sub}</div>}
    </>
  );
}
