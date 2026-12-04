/**
 * 设置·代码（照 Multica code-tab：code-vcs + pr-merge-status-row），只做 GitLab：
 * - 代码托管：一张卡片。每个 GitLab 连接一行（地址、已连接、连接账号、「新建仓库放在：」），右侧「…」里是
 *   设置新建仓库的组 / 复制 Webhook 地址 / 重新生成 Webhook / 断开；最后一行「自托管 GitLab」+「连接 / 再连接一个」，
 *   点了弹窗填实例地址和令牌，连上或重新生成后弹窗显示一次 Webhook 地址和密钥。
 *   「新建仓库放在哪个组」：项目资源「在 GitLab 上新建」建在这里，保存前控制面向 GitLab 查实；没设时行里黄字提醒。
 *   连不上时在出错的输入框下面写中文原因（connectErrorText），原始报错收进「详情」
 * - MR 与任务联动：MR 侧栏（vcs_pr_sidebar）、自动关联（vcs_auto_link）、数字员工提交带派活人的
 *   Co-authored-by（vcs_co_author）、「MR 合并后，任务状态改为」（pr_merge_status），每项一行说明；还没连 GitLab 时
 *   自动关联旁写「未连接 GitLab，连上后生效」。三个开关缺省都开
 * owner/admin 可改，成员只读。数字员工推分支、开 MR 用它自己的 GitLab 账号（员工环境变量 GITLAB_TOKEN；令牌只发给这里连过的 GitLab）。
 */
import type { TFunction } from 'i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { Copy, FolderGit2, FolderPlus, GitBranch, MoreHorizontal, RefreshCw, Unplug } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { TeamApiError, teamApi } from '../../api';
import { DialogHeader } from '../../issues/DialogHeader';
import { useStatusLabel } from '../../issues/pickers';
import { useTeamSpaceId } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { vcsConnectionsOptions, vcsKeys } from '../../query/pageQueries';
import { statusListOptions } from '../../query/queries';
import { useSpace } from '../../spaces/useSpace';
import { STATE } from '../../stateColors';
import type { VcsConnection } from '../../vcs/types';
import { SettingsSection, SettingsTab } from './SettingsLayout';
import { SelectField } from '@/components/ui/select';
import { Collapse } from '@/components/ui/collapse';

/** 合并能改到的分类与其内置状态；blocked 不算（合并不会把任务阻塞）。 */
const TARGET_CATEGORIES = [
  { category: 'started', builtIns: ['in_progress', 'in_review'] },
  { category: 'done', builtIns: ['done'] },
] as const;

export function mergeStatusValue(settings: Record<string, unknown> | undefined): string {
  const raw = settings?.pr_merge_status;
  if (raw === undefined || raw === null) return 'done';
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : 'none';
}

export interface ConnectError {
  /** 哪个输入框下面显示 */
  field: 'url' | 'token';
  message: string;
  /** 服务端原文，收进「详情」 */
  detail?: string;
}

/** 连接 GitLab 失败的原因归类成一句中文（服务端只给英文原文 + 错误码）。 */
export function connectErrorText(t: TFunction, error: unknown, url: string): ConnectError {
  if (!(error instanceof TeamApiError)) return { field: 'url', message: t('code.connectError.unknown', { url }) };
  const detail = error.message;
  // 只看「cannot reach GitLab at <地址>: 」后面的原因，地址里的字不参与归类
  const raw = detail.toLowerCase().replace(/^cannot reach gitlab at \S+?: /, '');
  if (error.code === 'team_vcs_unauthorized') return { field: 'token', message: t('code.connectError.token'), detail };
  if (error.code === 'team_vcs_token_required') return { field: 'token', message: t('code.connectError.tokenRequired') };
  if (error.code === 'team_vcs_instance_invalid') return { field: 'url', message: t('code.connectError.invalidUrl'), detail };
  if (error.code !== 'team_vcs_unreachable') return { field: 'url', message: t('code.connectError.unknown', { url }), detail };
  const http = /http (\d{3})/.exec(raw);
  const kind =
    /name or service not known|nodename nor servname|getaddrinfo|temporary failure in name resolution|errno -[235]\b|errno 1100[14]/.test(raw)
      ? 'dns'
      : /timed out|timeout/.test(raw)
        ? 'timeout'
        : /connection refused|errno 111\b|errno 10061/.test(raw)
          ? 'refused'
          : /certificate|ssl|tls/.test(raw)
            ? 'tls'
            : http?.[1] === '404'
              ? 'notGitlab'
              : http
                ? 'http'
                : 'unreachable';
  return { field: 'url', message: t(`code.connectError.${kind}`, { url, code: http?.[1] }), detail };
}

async function copy(text: string, ok: string, failed: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(ok);
  } catch {
    toast.error(failed);
  }
}

const NO_CONNECTIONS: VcsConnection[] = [];
const NO_STATUSES: never[] = [];

export function CodeSettings() {
  const { t } = useTranslation('teamVcs');
  const { confirm } = useConfirmDialog();
  const statusLabel = useStatusLabel();
  const spaceId = useTeamSpaceId();
  const { space, refresh } = useSpace(spaceId);
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
  const connections = useQuery(vcsConnectionsOptions(spaceId), teamQueryClient).data ?? NO_CONNECTIONS;
  const statuses = useQuery(statusListOptions(spaceId), teamQueryClient).data ?? NO_STATUSES;
  const [revealed, setRevealed] = useState<VcsConnection | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [groupOf, setGroupOf] = useState<VcsConnection | null>(null);
  const [saving, setSaving] = useState(false);

  const load = () => void teamQueryClient.invalidateQueries({ queryKey: vcsKeys.all(spaceId) });

  if (!space) return null;
  const canManage = space.role === 'owner' || space.role === 'admin';
  const settings = space.settings ?? {};

  const saveSettings = async (patch: Record<string, unknown>) => {
    setSaving(true);
    try {
      await teamApi.patch(base, { settings: patch });
      refresh();
    } catch (error) {
      toast.error(error instanceof TeamApiError ? error.message : t('code.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const rotate = async (conn: VcsConnection) => {
    const ok = await confirm({
      title: t('code.rotateTitle'),
      description: t('code.rotateDesc'),
      confirmText: t('code.rotate'),
    });
    if (!ok) return;
    try {
      setRevealed(await teamApi.post<VcsConnection>(`/team/v1/vcs/connections/${encodeURIComponent(conn.id)}/rotate-webhook`));
    } catch {
      toast.error(t('code.rotateFailed'));
    }
  };

  const disconnect = async (conn: VcsConnection) => {
    const ok = await confirm({
      title: t('code.disconnectTitle'),
      description: t('code.disconnectDesc'),
      confirmText: t('code.disconnect'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`/team/v1/vcs/connections/${encodeURIComponent(conn.id)}`);
      if (revealed?.id === conn.id) setRevealed(null);
      load();
    } catch {
      toast.error(t('code.disconnectFailed'));
    }
  };

  // 状态库没取到时也给内置状态：服务端认内置 key
  const groups = TARGET_CATEGORIES.map(({ category, builtIns }) => {
    const listed = statuses
      .filter((s) => s.category === category && !s.archived_at && s.key !== 'blocked')
      .map((s) => ({ key: s.key, name: statusLabel(s) }));
    const missing = builtIns.filter((k) => !listed.some((s) => s.key === k)).map((k) => ({ key: k, name: statusLabel(undefined, k) }));
    return { category, options: [...missing, ...listed] };
  });
  const stored = mergeStatusValue(settings);
  const offered = groups.some((g) => g.options.some((o) => o.key === stored));
  const mergeValue = offered || statuses.length === 0 ? stored : 'none';
  const example = `${space.issue_prefix}-123`;

  return (
    <SettingsTab>
      <SettingsSection title={t('code.hostingTitle')}>
        <ul className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          {connections.map((conn) => (
            <li key={conn.id} className={ROW_CLASS} data-testid="vcs-connection">
              <HostMark><GitBranch size={16} /></HostMark>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="truncate text-13 font-medium">GitLab · {conn.instance_url}</span>
                  <Chip className={STATE.green.tint}>{t('code.connected')}</Chip>
                </div>
                <div className={DESC_CLASS}>{t('code.connectedAs', { login: conn.account_login })}</div>
                <div className={DESC_CLASS} data-testid="vcs-repo-group">
                  {t('code.repoGroupLine')}
                  {conn.repo_namespace
                    ? <span className="font-mono text-[var(--text-primary)]">{conn.repo_namespace}</span>
                    : <span className="text-[var(--warning-fg)]">{t('code.repoGroupUnset')}</span>}
                  {canManage && (
                    <button type="button" onClick={() => setGroupOf(conn)}
                      className="ml-2 text-[var(--text-primary)] underline underline-offset-2 hover:text-[var(--text-secondary)]">
                      {conn.repo_namespace ? t('code.repoGroupEdit') : t('code.repoGroupSet')}
                    </button>
                  )}
                </div>
              </div>
              {canManage && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('code.actions', { url: conn.instance_url })}>
                      <MoreHorizontal size={14} />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setGroupOf(conn)}>
                      <FolderPlus size={14} />
                      {t('code.repoGroupMenu')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void copy(conn.webhook_url, t('code.copied'), t('code.copyFailed'))}>
                      <Copy size={14} />
                      {t('code.copyUrl')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void rotate(conn)}>
                      <RefreshCw size={14} />
                      {t('code.rotate')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="danger" onSelect={() => void disconnect(conn)}>
                      <Unplug size={14} />
                      {t('code.disconnect')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </li>
          ))}
          {(canManage || connections.length === 0) && (
            <li className={ROW_CLASS}>
              <HostMark><FolderGit2 size={16} /></HostMark>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-13 font-medium">{t('code.selfHosted')}</span>
                  {connections.length === 0 && <Chip className={STATE.gray.tint}>{t('code.notConnectedChip')}</Chip>}
                </div>
                {!canManage && <div className={DESC_CLASS}>{t('code.contactAdmin')}</div>}
              </div>
              {canManage && (
                <Button size="sm" variant="secondary" compact onClick={() => setConnectOpen(true)}>
                  {connections.length ? t('code.connectAnother') : t('code.connect')}
                </Button>
              )}
            </li>
          )}
        </ul>
      </SettingsSection>

      <SettingsSection title={t('code.linkingTitle')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          <SettingRow label={t('code.prSidebar')}>
            <Switch
              checked={settings.vcs_pr_sidebar !== false}
              disabled={!canManage || saving}
              aria-label={t('code.prSidebar')}
              onCheckedChange={(checked) => void saveSettings({ vcs_pr_sidebar: checked })}
            />
          </SettingRow>
          <SettingRow
            label={t('code.autoLink')}
            badge={connections.length === 0 ? <Chip className={STATE.gray.tint}>{t('code.notConnected')}</Chip> : null}
            desc={t('code.autoLinkDesc', { example })}
          >
            <Switch
              checked={settings.vcs_auto_link !== false}
              disabled={!canManage || saving}
              aria-label={t('code.autoLink')}
              onCheckedChange={(checked) => void saveSettings({ vcs_auto_link: checked })}
            />
          </SettingRow>
          <SettingRow
            label={t('code.coAuthor')}
            desc={<>{t('code.coAuthorDesc')} <code className="rounded bg-[var(--surface-chip)] px-1 py-0.5 font-mono">{t('code.coAuthorTrailer')}</code></>}
          >
            <Switch
              checked={settings.vcs_co_author !== false}
              disabled={!canManage || saving}
              aria-label={t('code.coAuthor')}
              onCheckedChange={(checked) => void saveSettings({ vcs_co_author: checked })}
            />
          </SettingRow>
          <SettingRow label={t('code.mergeStatus')} desc={t('code.mergeStatusDesc')}>
            <SelectField
              className="w-44"
              ariaLabel={t('code.mergeStatus')}
              value={mergeValue}
              disabled={!canManage || saving}
              onValueChange={(v) => v !== mergeValue && void saveSettings({ pr_merge_status: v })}
              options={[
                { value: 'none', label: t('code.mergeNone') },
                ...groups.flatMap((g) => g.options.map((o) => ({ value: o.key, label: o.name, group: t(`code.category.${g.category}`) }))),
              ]}
            />
          </SettingRow>
        </div>
      </SettingsSection>

      <ConnectDialog
        open={connectOpen}
        base={base}
        onOpenChange={setConnectOpen}
        onConnected={(created) => {
          setConnectOpen(false);
          setRevealed(created);
          load();
        }}
      />
      <WebhookDialog conn={revealed} onClose={() => setRevealed(null)} />
      <RepoGroupDialog conn={groupOf} onClose={() => setGroupOf(null)} onSaved={load} />
    </SettingsTab>
  );
}

const ROW_CLASS = 'flex items-center gap-3 px-4 py-3';
const DESC_CLASS = 'mt-0.5 text-12 text-muted-foreground';

/** 托管平台图标的方框（照 Multica HostMark） */
function HostMark({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)]">
      {children}
    </span>
  );
}

function Chip({ className, children }: { className: string; children: ReactNode }) {
  return <span className={cn('rounded-full px-2 py-0.5 text-12', className)}>{children}</span>;
}

/** 联动区的一行：标题（可带徽标）+ 一行说明，右边放控件 */
function SettingRow({ label, badge, desc, children }: { label: string; badge?: ReactNode; desc?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-13 font-medium">{label}</span>
          {badge}
        </div>
        {desc && <div className={DESC_CLASS}>{desc}</div>}
      </div>
      {children}
    </div>
  );
}

function DialogShell({ open, onOpenChange, title, subtitle, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle: string;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[88vh] w-[520px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={title} subtitle={subtitle} />
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 「连接 / 再连接一个」：填实例地址和令牌；连不上时在出错的输入框下面写中文原因，不弹 toast。 */
function ConnectDialog({ open, base, onOpenChange, onConnected }: {
  open: boolean;
  base: string;
  onOpenChange: (open: boolean) => void;
  onConnected: (created: VcsConnection) => void;
}) {
  const { t } = useTranslation('teamVcs');
  const [form, setForm] = useState({ instance_url: '', access_token: '' });
  const [error, setError] = useState<ConnectError | null>(null);
  const [busy, setBusy] = useState(false);
  // 离开过的空输入框才写「必填」，刚打开时不先吓人
  const [touched, setTouched] = useState({ url: false, token: false });
  useEffect(() => {
    if (!open) return;
    setForm({ instance_url: '', access_token: '' });
    setError(null);
    setTouched({ url: false, token: false });
  }, [open]);

  const edit = (patch: Partial<typeof form>) => {
    setForm({ ...form, ...patch });
    setError(null);
  };
  const url = form.instance_url.trim();
  const token = form.access_token.trim();
  const urlMissing = touched.url && !url;
  const tokenMissing = touched.token && !token;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!url || !token || busy) return;
    setBusy(true);
    setError(null);
    try {
      onConnected(await teamApi.post<VcsConnection>(`${base}/vcs/connections`, { instance_url: url, access_token: token }));
    } catch (e) {
      setError(connectErrorText(t, e, url));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell open={open} onOpenChange={(next) => !busy && onOpenChange(next)} title={t('code.connectTitle')} subtitle={t('code.connectDesc')}>
      <form className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-5 pt-2" noValidate onSubmit={(e) => void submit(e)}>
        <FormField label={t('code.instanceUrl')}
          error={error?.field === 'url' ? error.message : urlMissing ? t('code.connectError.urlRequired') : undefined}>
          {(control) => (
            <Input {...control} autoFocus value={form.instance_url} placeholder="https://gitlab.example.com"
              onChange={(instance_url) => edit({ instance_url })}
              onBlur={() => setTouched((s) => ({ ...s, url: true }))} />
          )}
        </FormField>
        {error?.field === 'url' && <ErrorDetail text={error.detail} />}
        <FormField label={t('code.token')} hint={t('code.tokenHint')}
          error={error?.field === 'token' ? error.message : tokenMissing ? t('code.connectError.tokenRequired') : undefined}>
          {(control) => (
            <Input {...control} secret mono value={form.access_token} onChange={(access_token) => edit({ access_token })}
              secretTipContentClassName="z-[10001]"
              onBlur={() => setTouched((s) => ({ ...s, token: true }))} />
          )}
        </FormField>
        {error?.field === 'token' && <ErrorDetail text={error.detail} />}
        <div className="mt-1 flex justify-end gap-2">
          <Dialog.Close asChild>
            <Button variant="secondary" disabled={busy}>{t('code.cancel')}</Button>
          </Dialog.Close>
          <Button type="submit" variant="cta" loading={busy} disabled={!url || !token || busy}>{t('code.connect')}</Button>
        </div>
      </form>
    </DialogShell>
  );
}

/** 连上或重新生成后显示一次 Webhook 地址和密钥。 */
function WebhookDialog({ conn, onClose }: { conn: VcsConnection | null; onClose: () => void }) {
  const { t } = useTranslation('teamVcs');
  const secret = conn?.webhook_secret ?? '';
  return (
    <DialogShell open={!!secret} onOpenChange={(next) => !next && onClose()} title={t('code.setupTitle')} subtitle={t('code.setupDesc')}>
      <div className="flex flex-col gap-3 px-6 pb-5 pt-2">
        {([['webhookUrl', conn?.webhook_url ?? ''], ['webhookSecret', secret]] as const).map(([key, value]) => (
          <div key={key} className="flex items-center gap-2">
            <span className="w-28 shrink-0 text-12 text-muted-foreground">{t(`code.${key}`)}</span>
            <code className="min-w-0 flex-1 truncate rounded bg-[var(--surface-chip)] px-2 py-1 font-mono text-12" data-testid={`vcs-${key}`}>
              {value}
            </code>
            <Button size="sm" variant="secondary" compact onClick={() => void copy(value, t('code.copied'), t('code.copyFailed'))}>
              {t('code.copy')}
            </Button>
          </div>
        ))}
        <p className="text-12 font-medium text-[var(--warning-fg)]">{t('code.secretWarning')}</p>
        <div className="mt-1 flex justify-end">
          <Button variant="cta" onClick={onClose}>{t('code.webhookDone')}</Button>
        </div>
      </div>
    </DialogShell>
  );
}

/** 「新建仓库放在哪个组」：保存时控制面先向 GitLab 查这个组在不在；留空 = 不用这个连接建仓库。 */
function RepoGroupDialog({ conn, onClose, onSaved }: { conn: VcsConnection | null; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation('teamVcs');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!conn) return;
    setValue(conn.repo_namespace);
    setError('');
  }, [conn]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!conn || busy) return;
    setBusy(true);
    setError('');
    try {
      await teamApi.patch(`/team/v1/vcs/connections/${encodeURIComponent(conn.id)}`, { repo_namespace: value.trim() });
      toast.success(t('code.repoGroupSaved'));
      onSaved();
      onClose();
    } catch (e) {
      const code = e instanceof TeamApiError ? e.code : '';
      setError(code === 'team_gitlab_namespace_not_found' ? t('code.repoGroupNotFound') : e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell open={!!conn} onOpenChange={(next) => !next && !busy && onClose()} title={t('code.repoGroup')} subtitle={conn ? `GitLab · ${conn.instance_url}` : ''}>
      <form className="flex flex-col gap-4 px-6 pb-5 pt-2" noValidate onSubmit={(e) => void submit(e)}>
        <FormField label={t('code.repoGroupPath')} hint={t('code.repoGroupHint')} error={error || undefined}>
          {(control) => (
            <Input {...control} autoFocus mono value={value} placeholder="kwork-projects" onChange={(v) => { setValue(v); setError(''); }} />
          )}
        </FormField>
        <div className="mt-1 flex justify-end gap-2">
          <Dialog.Close asChild>
            <Button variant="secondary" disabled={busy}>{t('code.cancel')}</Button>
          </Dialog.Close>
          <Button type="submit" variant="cta" loading={busy} disabled={busy || value.trim() === conn?.repo_namespace}>
            {t('code.repoGroupSave')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}

/** 连接失败的服务端原文，默认收起。 */
function ErrorDetail({ text }: { text?: string }) {
  const { t } = useTranslation('teamVcs');
  const [open, setOpen] = useState(false);
  if (!text) return null;
  return (
    <div className="-mt-1 text-12 text-[var(--text-tertiary)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="block cursor-pointer select-none text-left hover:text-[var(--text-secondary)]"
      >
        {t('code.connectError.detail')}
      </button>
      <Collapse open={open}>
        <pre className="mt-1 whitespace-pre-wrap break-all rounded-md bg-[var(--surface-chip)] px-2 py-1.5 font-mono">{text}</pre>
      </Collapse>
    </div>
  );
}
