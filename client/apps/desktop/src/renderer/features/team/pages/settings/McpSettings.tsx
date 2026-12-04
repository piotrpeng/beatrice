/**
 * 设置·MCP 服务器（照 Multica settings/components/mcp-tab.tsx）：团队空间共享的 MCP 库。
 * 在这里添加的不给任何数字员工，要到数字员工「Skill 与 MCP」页签逐个分配、按员工启停。
 * 配置只写不回读：列表只有名称、连接方式、分配给几名数字员工；「替换配置」从空白开始填一份完整的新配置，
 * 重命名在行内、不动配置和分配。owner / admin 能管，其他成员只读。
 */
import { Server } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { LoadFailed } from '../../components/LoadStates';
import { employeeError } from '../../employees/EmployeeForm';
import { McpRow, RenameInput, RowActions } from '../../mcp/EmployeeMcpTab';
import { McpServerDialog } from '../../mcp/McpServerDialog';
import { mcpApi, type LibraryMcpServer } from '../../mcp/mcp';
import { useTeamSpaceId } from '../../nav';
import { mcpKeys, mcpLibraryOptions } from '../../query/pageQueries';
import { teamQueryClient } from '../../query/client';
import { useTeamQuery } from '../../query/useTeamQuery';
import { useSpace } from '../../spaces/useSpace';
import { SettingsTab } from './SettingsLayout';

export function McpSettings() {
  const { t } = useTranslation('teamEmployees');
  const { confirm } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const { space } = useSpace(spaceId);
  const canManage = space?.role === 'owner' || space?.role === 'admin';
  const { data, loading, loadError } = useTeamQuery<LibraryMcpServer[]>(mcpLibraryOptions(spaceId), []);
  const refresh = () => void teamQueryClient.invalidateQueries({ queryKey: mcpKeys.all(spaceId) });
  const servers = Array.isArray(data) ? data : [];
  const names = useMemo(() => new Set(servers.map((s) => s.name)), [servers]);
  const [dialog, setDialog] = useState<{ server: LibraryMcpServer | null } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  // 弹窗按 server 变化重置表单，要给同一个对象
  const editing = useMemo(() => (dialog?.server ? { name: dialog.server.name, config: {}, transport: dialog.server.transport } : null),
    [dialog]);

  const fail = (e: unknown) => {
    toast.error(employeeError(t, e).text);
    throw e;
  };
  const save = async (name: string, config: Record<string, unknown>) => {
    const server = dialog?.server;
    await (server ? mcpApi.update(spaceId, server.id, { config }) : mcpApi.create(spaceId, name, config)).catch(fail);
    toast.success(server ? t('mcp.library.updated') : t('mcp.library.added'));
    refresh();
  };
  const rename = async (server: LibraryMcpServer, name: string) => {
    await mcpApi.update(spaceId, server.id, { name }).catch(fail);
    toast.success(t('mcp.library.renamed'));
    setRenaming(null);
    refresh();
  };
  const remove = async (server: LibraryMcpServer) => {
    const ok = await confirm({
      title: t('mcp.library.deleteTitle'),
      description: t('mcp.library.deleteDesc', { name: server.name }),
      confirmText: t('mcp.remove'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await mcpApi.remove(spaceId, server.id);
      toast.success(t('mcp.library.deleted'));
      refresh();
    } catch (e) {
      toast.error(employeeError(t, e).text);
    }
  };

  return (
    <SettingsTab>
      <div className="flex items-start justify-end gap-3">
        {canManage && (
          <Button size="sm" variant="cta" className="shrink-0" onClick={() => { setRenaming(null); setDialog({ server: null }); }}>
            {t('mcp.add')}
          </Button>
        )}
      </div>
      <div className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden')}>
        {servers.length > 0 ? (
          <ul className="divide-y divide-[var(--settings-theme-card-border)]" aria-label={t('mcp.library.title')}>
            {servers.map((s) => (
              <McpRow key={s.id} transport={s.transport}
                name={renaming === s.id ? (
                  <RenameInput initial={s.name} taken={names} label={t('mcp.rename')} onCancel={() => setRenaming(null)}
                    onSubmit={(name) => rename(s, name).catch(() => undefined)} />
                ) : s.name}>
                {renaming !== s.id && (
                  <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
                    {s.employee_count ? t('mcp.library.assignedCount', { count: s.employee_count }) : t('mcp.library.unassigned')}
                  </span>
                )}
                {canManage && renaming !== s.id && (
                  <RowActions name={s.name} configureLabel={t('mcp.library.replace')} onRename={() => setRenaming(s.id)}
                    onConfigure={() => { setRenaming(null); setDialog({ server: s }); }} onRemove={() => void remove(s)} />
                )}
              </McpRow>
            ))}
          </ul>
        ) : loadError ? (
          <LoadFailed message={loadError.message} onRetry={refresh} />
        ) : !loading && (
          <div className="px-4 py-10 text-center">
            <Server size={20} className="mx-auto text-[var(--text-tertiary)]" />
            <p className="mt-2 text-13 font-medium">{t('mcp.library.empty')}</p>
          </div>
        )}
      </div>
      <McpServerDialog
        open={dialog !== null}
        server={editing}
        existingNames={names}
        replacementMode={Boolean(dialog?.server)}
        onOpenChange={(open) => !open && setDialog(null)}
        onSave={save}
      />
    </SettingsTab>
  );
}
