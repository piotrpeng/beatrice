/** 列表与详情共用的小块：工作负载、Access 标签、筛选胶囊、行菜单与详情「⋯」菜单（编辑 / 复制 / 转交 / 停止全部运行 / 归档 / 恢复 / 删除）。 */
import { Archive, ArchiveRestore, ChevronDown, Copy, CopyPlus, Globe, Lock, MoreHorizontal, Pencil, Square, Trash2, UserRoundCog, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { STATE } from '../stateColors';
import { decodeTeamError } from '../api';
import { OptionsPicker } from '../issues/pickers';
import type { ContextMenuState } from '../components/contextMenu';
import { teamPath } from '../nav';
import { formatBytes } from '../skills/skills';
import { employeeApi, type Access, type TeamEmployee, type Workload } from './types';

export const WORKLOAD_DOT: Record<Workload, string> = {
  working: STATE.orange.dot,
  queued: STATE.gray.dot,
  idle: 'bg-[var(--remote-status-disconnected)]',
};

/** 详情标题旁：点和字同色，工作中是和任务上「工作中」同一个橙，排队用三级灰，空闲用次级文字色（比三级灰深，白底上看得清） */
const WORKLOAD_TONE: Record<Workload, { dot: string; text: string }> = {
  working: { dot: STATE.orange.dot, text: STATE.orange.text },
  queued: { dot: STATE.gray.dot, text: STATE.gray.text },
  idle: { dot: 'bg-[var(--text-secondary)]', text: 'text-[var(--text-secondary)]' },
};

/** 工作负载。列表里是圆点 + 小字；详情标题旁传 `limit` 是大一号的「● 空闲」/「● 工作中 n / 并发上限」（照 Multica「● Online · Idle」）。 */
export function WorkloadBadge({ state, running, queued, limit }: { state: Workload; running: number; queued: number; limit?: number }) {
  const { t } = useTranslation('teamEmployees');
  const text =
    state === 'working'
      ? limit
        ? t('workload.runningOf', { n: running, max: limit })
        : t('workload.working', { n: running })
      : state === 'queued'
        ? t('workload.queued', { n: queued })
        : t('workload.idle');
  if (limit) {
    return (
      <span
        data-workload={state}
        className={cn('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-13 font-medium', WORKLOAD_TONE[state].text)}
      >
        <span className={cn('size-2 shrink-0 rounded-full', WORKLOAD_TONE[state].dot)} aria-hidden />
        {text}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-[var(--text-secondary)]">
      <span className={cn('size-1.5 shrink-0 rounded-full', WORKLOAD_DOT[state])} aria-hidden />
      {text}
    </span>
  );
}

export const ACCESS_ICON: Record<Access, typeof Lock> = { private: Lock, members: Users, space: Globe };
export const ACCESS_LEVELS: Access[] = ['private', 'members', 'space'];

export function AccessBadge({ access }: { access: Access }) {
  const { t } = useTranslation('teamEmployees');
  const Icon = ACCESS_ICON[access];
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-[var(--text-secondary)]">
      <Icon size={12} strokeWidth={1.8} className="shrink-0" />
      {t(`access.${access}`)}
    </span>
  );
}

/** 筛选胶囊：和范围切换同一种圆角按钮，点开是和其它筛选同款的列表；选中非「全部」时按钮写出当前值。 */
export function FilterMenu<T extends string>({
  label,
  allLabel,
  value,
  options,
  onChange,
}: {
  label: string;
  allLabel: string;
  value: T | '';
  options: { value: T; label: string }[];
  onChange: (v: T | '') => void;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <OptionsPicker
      ariaLabel={label}
      searchable={options.length > 8}
      width="w-44"
      options={[{ value: '', label: allLabel }, ...options]}
      selected={[value]}
      onSelect={(v) => onChange(v as T | '')}
      trigger={
        <Button
          variant="secondary"
          size="sm"
          compact
          aria-label={label}
          className={cn('font-normal', current && 'text-[var(--text-primary)]')}
        >
          {current ? current.label : allLabel}
          <ChevronDown size={13} className="text-[var(--text-tertiary)]" />
        </Button>
      }
    />
  );
}

/** 复制（任何看得见的人，进预填好的新建表单）与归档 / 恢复 / 删除（所有者、空间 owner/admin）。 */
export function useEmployeeActions(spaceId: string, onChanged?: () => void) {
  const { t } = useTranslation('teamEmployees');
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.success(ok);
      onChanged?.();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };
  return {
    /** 照 Multica：不直接建，先进新建表单预填源员工的配置，确认后再创建 */
    copy: (emp: TeamEmployee) => navigate(`${teamPath(spaceId, 'employees')}?new=1&duplicate=${encodeURIComponent(emp.id)}`),
    /** 进员工详情的「设置」页签（列表行菜单的「编辑」，照 Multica #9818） */
    settings: (emp: TeamEmployee) => navigate(`${teamPath(spaceId, `employees/${encodeURIComponent(emp.id)}`)}?tab=settings`),
    archive: async (emp: TeamEmployee) => {
      const yes = confirm
        ? await confirm.confirm({
            title: t('actions.archiveConfirmTitle', { name: emp.name }),
            description: t('actions.archiveConfirmBody'),
            confirmText: t('actions.archive'),
            confirmVariant: 'destructive',
          })
        : true;
      if (yes) await run(() => employeeApi.archive(emp.id), t('actions.archived'));
    },
    restore: (emp: TeamEmployee) => run(() => employeeApi.restore(emp.id), t('actions.restored')),
    /** 照 Multica「Cancel all runs」：确认框写明停几个进行中、几个排队中。 */
    stopAll: async (emp: TeamEmployee, running: number, queued: number) => {
      const parts = [
        running > 0 && t('actions.stopAllRunning', { count: running }),
        queued > 0 && t('actions.stopAllQueued', { count: queued }),
      ].filter(Boolean);
      const yes = confirm
        ? await confirm.confirm({
            title: t('actions.stopAllConfirmTitle', { name: emp.name }),
            description: [
              t('actions.stopAllConfirmBody', { summary: parts.join(t('actions.stopAllJoiner')) }),
              running > 0 && t('actions.stopAllRunningNote'),
              t('actions.stopAllIrreversible'),
            ].filter(Boolean).join(''),
            confirmText: t('actions.stopAll'),
            cancelText: t('actions.stopAllKeep'),
            confirmVariant: 'destructive',
          })
        : true;
      if (!yes) return;
      try {
        const { cancelled } = await employeeApi.cancelRuns(emp.id);
        toast.success(cancelled ? t('actions.stoppedAll', { count: cancelled }) : t('actions.nothingToStop'));
        onChanged?.();
      } catch (e) {
        toast.error(decodeTeamError(e).message);
      }
    },
    /** 删除会清掉服务器上它的个人目录；确认框先问节点占了多少，问不到就不写大小。 */
    remove: async (emp: TeamEmployee) => {
      const bytes = await employeeApi.diskUsage(emp.id).then((r) => r.bytes, () => null);
      const yes = confirm
        ? await confirm.confirm({
            title: t('actions.deleteConfirmTitle', { name: emp.name }),
            description: [
              t('actions.deleteConfirmBody'),
              bytes != null && t('actions.deleteFrees', { size: formatBytes(bytes) }),
            ].filter(Boolean).join(' '),
            confirmText: t('actions.delete'),
            confirmVariant: 'destructive',
          })
        : true;
      if (!yes) return;
      try {
        await employeeApi.remove(emp.id);
        toast.success(t('actions.deleted'));
        navigate(teamPath(spaceId, 'employees'));
        onChanged?.();
      } catch (e) {
        const err = decodeTeamError(e);
        toast.error(t(`actions.deleteErrors.${err.code}`, { defaultValue: err.message }));
      }
    },
  };
}

/**
 * 「⋯」菜单。编辑（进设置页签）、复制、归档 / 恢复，列表行上右键弹出的也是它（传 `ctx`）；详情顶栏另有转交所有者（给了回调才出现）。
 * 「停止全部运行」照 Multica：能管它、没归档、有进行中或排队中的运行（`workload`）时才出现。归档、删除放最后、红字。
 */
export function EmployeeMenu({
  employee,
  actions,
  workload,
  onEdit,
  onTransfer,
  onCopyToSpace,
  triggerClassName,
  ctx,
}: {
  employee: TeamEmployee;
  actions: ReturnType<typeof useEmployeeActions>;
  workload?: { running: number; queued: number };
  onEdit?: () => void;
  onTransfer?: () => void;
  /** 复制到另一个团队空间（详情页给，打开选空间的弹窗） */
  onCopyToSpace?: () => void;
  triggerClassName?: string;
  ctx?: ContextMenuState;
}) {
  const { t } = useTranslation('teamEmployees');
  const archived = Boolean(employee.archived_at);
  const manage = Boolean(employee.can_manage);
  const { running = 0, queued = 0 } = workload ?? {};
  const items = [
    manage && !archived && onEdit && (
      <DropdownMenuItem key="edit" className={MENU_ITEM_CLASS} onSelect={onEdit}>
        <Pencil size={14} />
        {t('actions.edit')}
      </DropdownMenuItem>
    ),
    !archived && (
      <DropdownMenuItem key="copy" className={MENU_ITEM_CLASS} onSelect={() => void actions.copy(employee)}>
        <Copy size={14} />
        {t('actions.copy')}
      </DropdownMenuItem>
    ),
    !archived && onCopyToSpace && (
      <DropdownMenuItem key="copy-to-space" className={MENU_ITEM_CLASS} onSelect={onCopyToSpace}>
        <CopyPlus size={14} />
        {t('actions.copyToSpace')}
      </DropdownMenuItem>
    ),
    manage && onTransfer && (
      <DropdownMenuItem key="transfer" className={MENU_ITEM_CLASS} onSelect={onTransfer}>
        <UserRoundCog size={14} />
        {t('actions.transfer')}
      </DropdownMenuItem>
    ),
    manage && !archived && running + queued > 0 && (
      <DropdownMenuItem key="stop-all" className={MENU_ITEM_CLASS} onSelect={() => void actions.stopAll(employee, running, queued)}>
        <Square size={14} />
        {t('actions.stopAll')}
      </DropdownMenuItem>
    ),
    manage && archived && (
      <DropdownMenuItem key="restore" className={MENU_ITEM_CLASS} onSelect={() => void actions.restore(employee)}>
        <ArchiveRestore size={14} />
        {t('actions.restore')}
      </DropdownMenuItem>
    ),
  ].filter(Boolean);
  // 内置助手 Kwork 不能归档、不能删（照 Multica）
  const danger = manage && !employee.system_key && [
    !archived && (
      <DropdownMenuItem key="archive" variant="danger" className={MENU_ITEM_CLASS} onSelect={() => void actions.archive(employee)}>
        <Archive size={14} />
        {t('actions.archive')}
      </DropdownMenuItem>
    ),
    <DropdownMenuItem key="delete" variant="danger" className={MENU_ITEM_CLASS} onSelect={() => void actions.remove(employee)}>
      <Trash2 size={14} />
      {t('actions.delete')}
    </DropdownMenuItem>,
  ];
  if (items.length === 0 && !danger) return null;
  const content = (
    <>
      {items}
      {danger && items.length > 0 && <DropdownMenuSeparator />}
      {danger}
    </>
  );
  if (ctx) return ctx.menu(content, { className: 'min-w-[160px]' });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          tone="quiet"
          size="sm"
          compact
          aria-label={t('actions.more')}
          className={cn('px-1.5', triggerClassName)}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreHorizontal size={15} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[160px]" onClick={(e) => e.stopPropagation()}>
        {content}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
