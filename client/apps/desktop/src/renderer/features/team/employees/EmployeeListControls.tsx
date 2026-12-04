/**
 * 数字员工列表的工具栏件（照 Multica agent-list-toolbar / agent-batch-toolbar / sparkline）：
 * 多选筛选胶囊（所有者、模型，每项带个数）、「显示」浮层（排序字段 + 方向、列显隐）、7 天走势小柱图、多选后的批量归档 / 恢复条。
 */
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, ChevronDown, SlidersHorizontal, X } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SelectField } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { OptionsPicker } from '../issues/pickers';
import { decodeTeamError } from '../api';
import { usePresence } from '../components/motion';
import { COLUMN_KEYS, SORT_DEFAULT, SORT_FIELDS, type DayBucket, type ListView } from './activity';
import { employeeApi, type TeamEmployee } from './types';

/** 多选筛选：选了几项就在按钮上写几，每项右边是个数（照 Multica 筛选子菜单）；列表和其它选人处同款，多于 8 项可搜 */
export function MultiFilterMenu({
  label,
  value,
  options,
  onToggle,
}: {
  label: string;
  value: string[];
  options: { value: string; label: string; count: number; icon?: ReactNode }[];
  onToggle: (v: string) => void;
}) {
  return (
    <OptionsPicker
      multiple
      ariaLabel={label}
      searchable={options.length > 8}
      options={options.map((o) => ({
        value: o.value,
        label: o.label,
        icon: o.icon,
        trailing: <span className="pl-3 text-12 tabular-nums text-[var(--text-secondary)]">{o.count}</span>,
      }))}
      selected={value}
      onSelect={onToggle}
      trigger={
        <Button variant="secondary" size="sm" compact aria-label={label} className={cn('font-normal', value.length > 0 && 'text-[var(--text-primary)]')}>
          {label}
          {value.length > 0 && <span className="rounded bg-[var(--surface-chip)] px-1 text-11 tabular-nums">{value.length}</span>}
          <ChevronDown size={13} className="text-[var(--text-tertiary)]" />
        </Button>
      }
    />
  );
}

function SwitchRow({ label, checked, onChange }: { label: string; checked: boolean; onChange: () => void }) {
  const id = useId();
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-[var(--surface-hover)]">
      <span id={id} className="min-w-0 flex-1 truncate">
        {label}
      </span>
      <Switch checked={checked} onCheckedChange={onChange} aria-labelledby={id} />
    </label>
  );
}

/** 「显示」：排序（字段 + 升降序）、列显隐（照 Multica agent-list-toolbar 的 Display 浮层） */
export function ListDisplayMenu({ view, onChange }: { view: ListView; onChange: (view: ListView) => void }) {
  const { t } = useTranslation('teamEmployees');
  const asc = view.sortDirection === 'asc';
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" compact className="font-normal" aria-label={t('display.label')}>
          <SlidersHorizontal size={13} />
          {t('display.label')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-2">
        <div className="px-2 pb-1 text-12 font-medium text-[var(--text-secondary)]">{t('display.sortBy')}</div>
        <div className="flex items-center gap-1 px-2 pb-2">
          <SelectField
            ariaLabel={t('display.sortBy')}
            size="sm"
            className="min-w-0 flex-1"
            value={view.sortField}
            onValueChange={(field) => onChange({ ...view, sortField: field, sortDirection: SORT_DEFAULT[field] })}
            options={SORT_FIELDS.map((f) => ({ value: f, label: t(`sort.${f}`) }))}
          />
          <TeamTip text={asc ? t('display.asc') : t('display.desc')}>
            <Button
              variant="secondary"
              size="sm"
              compact
              className="px-1.5"
              aria-label={asc ? t('display.asc') : t('display.desc')}
              onClick={() => onChange({ ...view, sortDirection: asc ? 'desc' : 'asc' })}
            >
              {asc ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
            </Button>
          </TeamTip>
        </div>
        <div className="border-t border-[var(--border-default)] px-2 pb-1 pt-2 text-12 font-medium text-[var(--text-secondary)]">{t('display.columns')}</div>
        {COLUMN_KEYS.map((key) => (
          <SwitchRow
            key={key}
            label={t(`columns.${key}`)}
            checked={!view.hidden.includes(key)}
            onChange={() =>
              onChange({ ...view, hidden: view.hidden.includes(key) ? view.hidden.filter((k) => k !== key) : [...view.hidden, key] })
            }
          />
        ))}
      </PopoverContent>
    </Popover>
  );
}

/**
 * 堆叠小柱图（照 Multica Sparkline）：柱高是当天运行数（按这名员工自己的最大值缩放），底部成功、中间已停止、顶部失败标红；
 * 底下一条淡色基线，没跑过的员工也看得出是一行。
 */
export function Sparkline({ buckets, width = 64, height = 20 }: { buckets: DayBucket[]; width?: number; height?: number }) {
  const n = buckets.length;
  const gap = 1;
  const col = Math.max(1, Math.floor((width - gap * (n - 1)) / Math.max(1, n)));
  const offset = Math.floor((width - (col * n + gap * (n - 1))) / 2);
  const max = Math.max(1, ...buckets.map((b) => b.total));
  const usable = height - 1;
  const h = (v: number) => (v > 0 ? Math.max(1, Math.round((usable * v) / max)) : 0);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden data-testid="sparkline">
      <rect x={0} y={height - 1} width={width} height={1} fill="var(--text-tertiary)" fillOpacity={0.3} />
      {buckets.map((b, i) => {
        if (b.total === 0) return null;
        const total = h(b.total);
        const failed = Math.min(total, h(b.failed));
        const completed = Math.min(total - failed, h(b.completed));
        const neutral = total - failed - completed;
        const x = offset + i * (col + gap);
        const top = height - 1 - total;
        return (
          <g key={i}>
            {completed > 0 && <rect x={x} y={top + failed + neutral} width={col} height={completed} fill="var(--msg-link)" fillOpacity={0.6} />}
            {neutral > 0 && <rect x={x} y={top + failed} width={col} height={neutral} fill="var(--text-tertiary)" fillOpacity={0.6} />}
            {failed > 0 && <rect x={x} y={top} width={col} height={failed} fill="var(--error-fg)" />}
          </g>
        );
      })}
    </svg>
  );
}

/**
 * 多选后的批量条（照 Multica agent-batch-toolbar）：「已选 N 项 ×」、有已归档的给「恢复」、有没归档的给「归档」（先确认）；
 * 选中的里有管不了的就按不了。逐个调接口，失败的报第一条原因。
 */
export function EmployeeBatchBar({
  selected,
  onClear,
  onDone,
}: {
  selected: TeamEmployee[];
  onClear: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const confirm = useOptionalConfirmDialog();
  const [busy, setBusy] = useState(false);
  // 取消勾选后条先播完退场动画再卸，退场期间「已选 N 项」和按钮按最后一次的选择画（点不了）
  const presence = usePresence(selected.length ? selected : null);
  if (!presence.value) return null;
  const picked = presence.value;
  const manageable = picked.every((e) => e.can_manage);
  // 内置助手 Kwork 不能归档（照 Multica）：批量归档跳过它
  const active = picked.filter((e) => !e.archived_at && !e.system_key);
  const archived = picked.filter((e) => e.archived_at);

  const run = async (targets: TeamEmployee[], fn: (id: string) => Promise<unknown>, done: string) => {
    setBusy(true);
    const settled = await Promise.allSettled(targets.map((e) => fn(e.id)));
    setBusy(false);
    const failed = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (failed.length) toast.error(t('batch.partial', { ok: settled.length - failed.length, failed: failed.length, reason: decodeTeamError(failed[0].reason).message }));
    else toast.success(done);
    onClear();
    onDone();
  };
  const archive = async () => {
    const yes = confirm
      ? await confirm.confirm({
          title: active.length === 1 ? t('actions.archiveConfirmTitle', { name: active[0].name }) : t('batch.archiveTitle', { count: active.length }),
          description: t('actions.archiveConfirmBody'),
          confirmText: t('actions.archive'),
          confirmVariant: 'destructive',
        })
      : true;
    if (yes) await run(active, employeeApi.archive, t('actions.archived'));
  };
  const BTN = 'flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)] disabled:opacity-50';
  return (
    // 居中位移放在外层：动画的 transform 会盖掉元素自己的 translate
    <div className="absolute bottom-4 left-1/2 z-[5] -translate-x-1/2 max-[899px]:bottom-[calc(1rem+var(--chat-launcher-clearance,0px))]">
      <div
        role="toolbar"
        aria-label={t('batch.label')}
        ref={presence.ref}
        data-state={presence.state}
        onAnimationEnd={presence.onAnimationEnd}
        className="team-rise flex items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 shadow-lg"
      >
        <span className="px-1 text-xs font-medium">{t('batch.selected', { count: picked.length })}</span>
        <button type="button" aria-label={t('batch.clear')} className={BTN} onClick={onClear}>
          <X className="h-3.5 w-3.5" />
        </button>
        <span className="mx-1 h-4 w-px bg-[var(--border-default)]" />
        {archived.length > 0 && (
          <button type="button" className={BTN} disabled={!manageable || busy} onClick={() => void run(archived, employeeApi.restore, t('actions.restored'))}>
            <ArchiveRestore className="h-3.5 w-3.5" />
            {t('actions.restore')}
          </button>
        )}
        {active.length > 0 && (
          <button type="button" className={`${BTN} text-[var(--error-fg)]`} disabled={!manageable || busy} onClick={() => void archive()}>
            <Archive className="h-3.5 w-3.5" />
            {t('actions.archive')}
          </button>
        )}
      </div>
    </div>
  );
}
