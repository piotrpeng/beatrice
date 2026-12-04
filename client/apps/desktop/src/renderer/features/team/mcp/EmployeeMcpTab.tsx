/**
 * 数字员工详情「能力 → MCP」（照 Solo 的 Skill、插件页：一个列表），三个来源合在一起：
 *
 * - 它自己的：存在 `mcp_config` 里，界面上重命名 / 编辑配置（弹窗，可视化或 JSON）/ 删除，员工自己经 `my_mcp_set`
 *   装的也落在这里（ADR-0024 第 10 条）。可能含令牌，只有能管它的人看得到（别人看到「已配置」）
 * - 团队空间分配的：标「团队空间」，按它启停（停用保留分配）、移除；配置在空间设置里，这里看不到
 * - 它在工位里自己装的（`.claude.json` / Codex `config.toml`，经节点只读出名称）：标「它自己装的」，只读；
 *   和上面同名的标「已被覆盖」（派发时上面的同名条目替掉它）
 *
 * 「添加」下拉二选一：新建一条，或从团队空间库里挑没分配的。改动都立即保存，从下一次运行生效。
 */
import { EmployeeTabHeader } from '../employees/EmployeeTabHeader';
import { ChevronDown, Pencil, Plus, Settings2, Trash2, X } from 'lucide-react';
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { employeeError } from '../employees/EmployeeForm';
import { employeeApi, type TeamEmployee } from '../employees/types';
import { CAPABILITY_LIST_CLASS, CAPABILITY_ROW_CLASS, CapabilityEmpty, Chip } from '../employees/CapabilityList';
import { mcpAssignedOptions, mcpLibraryOptions, mcpLocalOptions } from '../query/pageQueries';
import { useTeamQuery } from '../query/useTeamQuery';
import { McpServerDialog } from './McpServerDialog';
import {
  MCP_NAME_RE,
  listOwnMcpServers,
  mcpApi,
  removeOwnMcpServer,
  upsertOwnMcpServer,
  type LibraryMcpServer,
  type LocalMcpServer,
  type OwnMcpServer,
} from './mcp';

/** 一行：名称 + 连接方式，右边放徽标和操作 */
export function McpRow({ name, transport, children }: { name: ReactNode; transport: string; children?: ReactNode }) {
  const { t } = useTranslation('teamEmployees');
  return (
    <li className="flex min-h-12 items-center gap-3 px-4 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="truncate text-13 font-medium text-[var(--text-primary)]">{name}</div>
        <div className="truncate text-12 text-[var(--text-secondary)]">{t(`mcp.transport.${transport}`, { defaultValue: transport })}</div>
      </div>
      {children}
    </li>
  );
}

/** 行内改名：Enter 保存，Esc 取消；名称规则和弹窗一样 */
export function RenameInput({ initial, taken, label, onCancel, onSubmit }: {
  initial: string;
  taken: Set<string>;
  label: string;
  onCancel: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const { t } = useTranslation('teamEmployees');
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const name = draft.trim();
  const error = !name ? t('mcp.dialog.nameRequired') : !MCP_NAME_RE.test(name) ? t('mcp.dialog.nameInvalid')
    : name !== initial && taken.has(name) ? t('mcp.dialog.nameDuplicate') : null;
  const submit = async () => {
    if (error || busy) return;
    if (name === initial) return onCancel();
    setBusy(true);
    try {
      await onSubmit(name);
    } finally {
      setBusy(false);
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') void submit();
    if (e.key === 'Escape') onCancel();
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex items-center gap-2">
        <Input autoFocus mono size="sm" className="min-w-0 flex-1" value={draft} onChange={setDraft} ariaLabel={label}
          error={Boolean(error)} onKeyDown={onKeyDown} disabled={busy} />
        <Button size="xs" variant="primary" compact disabled={Boolean(error)} loading={busy} onClick={() => void submit()}>
          {t('mcp.renameSave')}
        </Button>
        <Button size="xs" variant="secondary" compact disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
      </div>
      {error && <p className="text-12 text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}

/** 行尾三个图标按钮：重命名、编辑 / 替换配置、删除 */
export function RowActions({ name, configureLabel, onRename, onConfigure, onRemove }: {
  name: string;
  configureLabel: string;
  onRename: () => void;
  onConfigure: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const btn = (label: string, icon: ReactNode, onClick: () => void) => (
    <TeamTip text={label}>
      <Button size="xs" variant="secondary" tone="quiet" compact aria-label={`${label} ${name}`} onClick={onClick}>
        {icon}
      </Button>
    </TeamTip>
  );
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      {btn(t('mcp.rename'), <Pencil size={13} />, onRename)}
      {btn(configureLabel, <Settings2 size={13} />, onConfigure)}
      {btn(t('mcp.remove'), <Trash2 size={13} />, onRemove)}
    </div>
  );
}

export function EmployeeMcpTab({ employee, onSaved }: { employee: TeamEmployee; onSaved: (e: TeamEmployee) => void }) {
  const { t } = useTranslation('teamEmployees');
  const dialog = useOptionalConfirmDialog();
  const editable = Boolean(employee.can_manage) && !employee.archived_at;
  const redacted = employee.mcp_config === null;
  const own = useMemo(() => listOwnMcpServers(employee.mcp_config), [employee.mcp_config]);
  const ownNames = useMemo(() => new Set(own.map((s) => s.name)), [own]);
  const assigned = useTeamQuery<LibraryMcpServer[]>(mcpAssignedOptions(employee.space_id, employee.id), []);
  const library = useTeamQuery<LibraryMcpServer[]>(mcpLibraryOptions(employee.space_id), []);
  const local = useTeamQuery<LocalMcpServer[]>(mcpLocalOptions(employee.space_id, employee.id), []);
  const spaceRows = Array.isArray(assigned.data) ? assigned.data : [];
  const localRows = Array.isArray(local.data) ? local.data : [];
  const assignedIds = new Set(spaceRows.map((r) => r.id));
  const available = (Array.isArray(library.data) ? library.data : []).filter((s) => !assignedIds.has(s.id));
  // 运行时实际拿到的名字：自己的 + 启用的空间条目，盖掉工位里同名的
  const effective = new Set([...ownNames, ...spaceRows.filter((s) => s.enabled !== false).map((s) => s.name)]);
  const [editing, setEditing] = useState<OwnMcpServer | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);

  const save = async (doc: Record<string, unknown>, done: string) => {
    try {
      onSaved(await employeeApi.update(employee.id, { mcp_config: doc }));
      toast.success(done);
    } catch (e) {
      toast.error(employeeError(t, e).text);
      throw e;
    }
  };
  const removeOwn = async (server: OwnMcpServer) => {
    const ok = !dialog || await dialog.confirm({
      title: t('mcp.own.deleteTitle', { name: server.name }),
      description: t('mcp.own.deleteDesc'),
      confirmText: t('mcp.remove'),
      confirmVariant: 'destructive',
    });
    if (ok) await save(removeOwnMcpServer(employee.mcp_config, server), t('mcp.own.deleted')).catch(() => undefined);
  };
  const runSpace = async (fn: () => Promise<LibraryMcpServer[]>, done?: string) => {
    try {
      assigned.setData(await fn());
      if (done) toast.success(done);
    } catch (e) {
      toast.error(employeeError(t, e).text);
      assigned.refresh();
    }
  };

  const failures = [assigned.loadError ? employeeError(t, assigned.loadError).text : null,
    local.loadError ? t('mcp.localFailed') : null].filter(Boolean);
  const loading = assigned.loading || local.loading;
  const redactedNote = redacted && employee.mcp_config_redacted;
  const empty = own.length + spaceRows.length + localRows.length === 0 && !redactedNote;

  return (
    <section className="flex flex-col gap-3" aria-label={t('tabs.mcp')}>
      <EmployeeTabHeader title={t('tabs.mcp')}>
        {editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="secondary" compact>
                <Plus size={14} />
                {t('mcp.addMenu')}
                <ChevronDown size={13} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-80 max-w-80 overflow-auto">
              {!redacted && (
                <>
                  <DropdownMenuItem onSelect={() => { setRenaming(null); setEditing(null); setDialogOpen(true); }}>
                    {t('mcp.addNew')}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuLabel>{t('mcp.space.add')}</DropdownMenuLabel>
              {available.map((s) => (
                <DropdownMenuItem key={s.id} className="gap-3"
                  onSelect={() => void runSpace(() => mcpApi.assign(employee.id, s.id), t('mcp.space.added'))}>
                  <span className="min-w-0 flex-1 truncate">{s.name}</span>
                  <span className="shrink-0 text-12 text-[var(--text-secondary)]">
                    {t(`mcp.transport.${s.transport}`, { defaultValue: s.transport })}
                  </span>
                </DropdownMenuItem>
              ))}
              {available.length === 0 && (
                <p className="max-w-72 px-2 py-1.5 text-12 text-[var(--text-secondary)]">
                  {library.loadError ? employeeError(t, library.loadError).text
                    : spaceRows.length > 0 ? t('mcp.space.noneLeft') : t('mcp.space.libraryEmpty')}
                </p>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </EmployeeTabHeader>
      {failures.map((text) => <CapabilityEmpty key={text} tone="error">{text}</CapabilityEmpty>)}
      {empty && !loading && failures.length === 0 && <CapabilityEmpty>{t('mcp.empty')}</CapabilityEmpty>}
      {!empty && (
        <ul className={CAPABILITY_LIST_CLASS}>
          {redactedNote && (
            <li className={cn(CAPABILITY_ROW_CLASS, 'text-13 text-[var(--text-secondary)]')}>{t('settings.mcpRedacted')}</li>
          )}
          {own.map((s) => (
            <McpRow key={`own:${s.name}`} transport={s.transport}
              name={renaming === s.name ? (
                <RenameInput initial={s.name} taken={ownNames} label={t('mcp.rename')} onCancel={() => setRenaming(null)}
                  onSubmit={async (name) => {
                    // 失败时 save 已 toast，输入框留着让用户改完再提交
                    try {
                      await save(upsertOwnMcpServer(employee.mcp_config, s, name, s.config), t('mcp.own.renamed'));
                      setRenaming(null);
                    } catch {
                      /* 保留输入框 */
                    }
                  }} />
              ) : s.name}>
              {!s.enabled && <Chip>{t('mcp.disabled')}</Chip>}
              {editable && renaming !== s.name && (
                <RowActions name={s.name} configureLabel={t('mcp.editConfig')} onRename={() => setRenaming(s.name)}
                  onConfigure={() => { setRenaming(null); setEditing(s); setDialogOpen(true); }}
                  onRemove={() => void removeOwn(s)} />
              )}
            </McpRow>
          ))}
          {spaceRows.map((s) => (
            <McpRow key={`space:${s.id}`} name={s.name} transport={s.transport}>
              {ownNames.has(s.name) ? <Chip>{t('mcp.overridden')}</Chip> : <Chip>{t('mcp.fromSpace')}</Chip>}
              {editable ? (
                <>
                  <Switch checked={s.enabled !== false} aria-label={t('mcp.space.toggle', { name: s.name })}
                    onCheckedChange={(enabled) => void runSpace(() => mcpApi.setEnabled(employee.id, s.id, enabled))} />
                  <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('mcp.space.remove', { name: s.name })}
                    onClick={() => void runSpace(() => mcpApi.unassign(employee.id, s.id), t('mcp.space.removed'))}>
                    <X size={13} />
                  </Button>
                </>
              ) : s.enabled === false && <Chip>{t('mcp.disabled')}</Chip>}
            </McpRow>
          ))}
          {localRows.map((s) => (
            <McpRow key={`local:${s.name}`} name={<span className={cn(effective.has(s.name) && 'opacity-60')}>{s.name}</span>}
              transport={s.transport}>
              <Chip>{effective.has(s.name) ? t('mcp.overridden') : t('mcp.selfInstalled')}</Chip>
              {!effective.has(s.name) && !s.enabled && <Chip>{t('mcp.localDisabled')}</Chip>}
            </McpRow>
          ))}
        </ul>
      )}
      <McpServerDialog open={dialogOpen} server={editing} existingNames={ownNames} hideNameWhenEditing onOpenChange={setDialogOpen}
        onSave={(name, config) => save(upsertOwnMcpServer(employee.mcp_config, editing, name, config),
          editing ? t('mcp.own.updated') : t('mcp.own.added'))} />
    </section>
  );
}
