/**
 * 数字员工详情页各页签：概览（开场建议）、指令、环境变量、SSH 主机、常规 / 谁能用 / 工具（运行列表在 EmployeeRuns，Skill 在 skills/EmployeeSkillsTab）。
 * 二级页标题、说明和操作放在卡片外的共用页头；手动「保存」在卡片底部右侧，没改动时按不了，存好后按钮旁写 2 秒「已保存」。
 * 常规、谁能用、工具没有保存按钮，改完自动存（见 SettingsTab）；「能力 → MCP」在 mcp/EmployeeMcpTab。
 * 报错只显示中文，服务端原文放 title。
 * 指令有没保存的修改，以及设置页签里存不了的修改，通过 `onDirtyChange` 告诉详情页，离开前由详情页问「放弃修改 / 继续编辑」。
 */
import { teamScrollBehavior } from '../components/motion';
import { Check, Copy, Eye, EyeOff, Plus, Server, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { AwbRemoteHostsSection } from '@/components/settings/AwbRemoteHostsSection';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { useSoloSshHosts } from '../SoloSshHostPicker';
import { TeamApiError } from '../api';
import { EmployeeTabHeader } from './EmployeeTabHeader';
import {
  AccessPicker,
  FIELD_CLASS,
  Field,
  FormSection,
  IdentityFields,
  RuntimeFields,
  StartersEditor,
  ToolFields,
  employeeError,
  isNameTaken,
  type EmployeeError,
} from './EmployeeForm';
import {
  concurrencyValid,
  draftOf,
  draftPayload,
  employeeApi,
  employeeSshCall,
  identityTooLong,
  type EmployeeDraft,
  type SpaceMember,
  type TeamEmployee,
} from './types';
import { useAutoSave } from './useAutoSave';
import { sameName, useNameTaken } from './useEmployees';

/** 详情页的一页：顶部页签「能力」「设置」下面再按左侧小导航分页 */
export type DetailTab =
  | 'overview' | 'work' | 'instructions' | 'skills' | 'mcp' | 'tools' | 'integrations' | 'workspace' | 'general' | 'access' | 'env' | 'ssh'
  | 'history';

/** 页签正文：撑满详情页宽度，各页签同宽同卡片 */
export const TAB_BODY = 'flex w-full flex-col gap-3';

/** 存好后亮 2 秒「已保存」 */
function useJustSaved(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const mark = () => {
    setOn(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOn(false), 2000);
  };
  return [on, mark];
}

/** 把「有没保存的修改」报给详情页；页签卸载时清掉 */
function useReportDirty(dirty: boolean, onDirtyChange?: (dirty: boolean) => void) {
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
}

/** 卡片底部的操作行：说明 / 报错在左，「已保存」和实心主按钮在最右 */
function SaveBar({
  dirty,
  busy,
  saved,
  error,
  note,
  onSave,
}: {
  dirty: boolean;
  busy: boolean;
  saved?: boolean;
  error?: EmployeeError | null;
  note?: ReactNode;
  onSave: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex items-center justify-end gap-3">
      {error ? (
        <p role="alert" className="min-w-0 flex-1 text-sm text-[var(--error-fg)]" title={error.raw || undefined}>
          {error.text}
        </p>
      ) : (
        <span className="min-w-0 flex-1 text-12 text-[var(--text-secondary)]">{note}</span>
      )}
      {saved && !dirty && (
        <span role="status" className="flex items-center gap-1 text-12 text-[var(--text-secondary)]">
          <Check size={13} />
          {t('common.saved')}
        </span>
      )}
      <Button variant="cta" size="md" compact onClick={onSave} disabled={!dirty || busy} loading={busy}>
        {t('common.save')}
      </Button>
    </div>
  );
}

/** 单个换行也换行显示（Markdown 默认会把它当空格） */
export const keepLineBreaks = (text: string) => text.replace(/([^\n])\n(?=[^\n])/g, '$1  \n');

export function StartersCard({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  if (employee.starters.length === 0) return null;
  return (
    <section className={SETTINGS_CARD_CLASS} aria-label={t('form.starters')}>
      <h2 className="px-4 pb-2 pt-3.5 text-14 font-medium text-[var(--settings-section-title)]">{t('form.starters')}</h2>
      <ul className="divide-y divide-[var(--settings-theme-card-border)] border-t border-[var(--settings-theme-card-border)]">
        {employee.starters.map((s, i) => (
          <li key={i} className="px-4 py-2.5">
            <div className="text-13 font-medium text-[var(--text-primary)]">{s.label}</div>
            <div className="text-12 text-[var(--text-secondary)]">{s.prompt}</div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 指令：能管理的人直接在大框里改，一个「保存」；其他人看按 Markdown 渲染、保留换行的正文。 */
export function InstructionsTab({
  employee,
  onSaved,
  onDirtyChange,
}: {
  employee: TeamEmployee;
  onSaved: (e: TeamEmployee) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const [text, setText] = useState(employee.instructions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<EmployeeError | null>(null);
  const [saved, markSaved] = useJustSaved();
  const dirty = Boolean(employee.can_manage) && text !== employee.instructions;
  useReportDirty(dirty, onDirtyChange);
  // 远端值变了：本地没有未保存的改动（text 还是上次同步的值）才覆盖
  const synced = useRef(employee.instructions);
  useEffect(() => {
    setText((cur) => (cur === synced.current ? employee.instructions : cur));
    synced.current = employee.instructions;
  }, [employee.instructions]);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await employeeApi.update(employee.id, { instructions: text });
      // 服务端会去掉首尾空白：换成保存后的值，不然末尾多个换行就一直显示「有未保存修改」；保存期间又改了的不动
      setText((cur) => (cur === text ? next.instructions : cur));
      synced.current = next.instructions;
      onSaved(next);
      markSaved();
    } catch (e) {
      setError(employeeError(t, e));
    } finally {
      setBusy(false);
    }
  };
  if (!employee.can_manage) {
    return (
      <div className={TAB_BODY}>
        <EmployeeTabHeader title={t('form.instructions')} />
        <section className={cn(SETTINGS_CARD_CLASS, 'px-4 py-3.5')} aria-label={t('form.instructions')}>
          {employee.instructions ? (
            <div className="text-15 leading-[1.6]">
              <MarkdownRenderer content={keepLineBreaks(employee.instructions)} workingDir="" allowPrivilegedLinks={false} />
            </div>
          ) : (
            <p className="text-13 text-[var(--text-secondary)]">{t('detail.noInstructions')}</p>
          )}
        </section>
      </div>
    );
  }
  return (
    <div className={TAB_BODY}>
      <EmployeeTabHeader title={t('form.instructions')} />
      <section className={cn(SETTINGS_CARD_CLASS, 'gap-3 px-4 py-3.5')} aria-label={t('form.instructions')}>
        <Textarea
          value={text}
          onChange={setText}
          rows={18}
          aria-label={t('form.instructions')}
          placeholder={t('form.instructionsPlaceholder')}
          className={cn(FIELD_CLASS, 'min-h-[320px] resize-y text-15 leading-[1.6]')}
        />
        <SaveBar dirty={dirty} busy={busy} saved={saved} error={error} onSave={() => void save()} />
      </section>
    </div>
  );
}

interface EnvRow {
  key: string;
  value: string;
  shown: boolean;
}

export function EnvTab({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  const [rows, setRows] = useState<EnvRow[] | null>(null);
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<EmployeeError | null>(null);
  const [justSaved, markSaved] = useJustSaved();
  const list = useRef<HTMLDivElement>(null);
  /** 点「添加变量」的次数：新行画出来后把光标放进它的变量名（浏览器顺带把它滚进视口） */
  const [addedAt, setAddedAt] = useState(0);
  useEffect(() => {
    if (addedAt === 0) return;
    const keys = list.current?.querySelectorAll<HTMLInputElement>('input[aria-label="' + t('env.key') + '"]');
    keys?.[keys.length - 1]?.focus();
  }, [addedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const toRows = (env: Record<string, string> | undefined) => Object.entries(env ?? {}).map(([key, value]) => ({ key, value, shown: false }));
  const asMap = (list: EnvRow[]) => Object.fromEntries(list.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]));
  useEffect(() => {
    employeeApi
      .getEnv(employee.id)
      .then(({ env }) => {
        setRows(toRows(env));
        setSaved(JSON.stringify(env ?? {}));
      })
      .catch((e) => setError(employeeError(t, e)));
  }, [employee.id, t]);
  const set = (i: number, patch: Partial<EnvRow>) => setRows((r) => (r ?? []).map((row, j) => (i === j ? { ...row, ...patch } : row)));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const out = await employeeApi.putEnv(employee.id, asMap(rows ?? []));
      setRows(toRows(out.env));
      setSaved(JSON.stringify(out.env ?? {}));
      markSaved();
    } catch (e) {
      setError(employeeError(t, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={TAB_BODY}>
      <EmployeeTabHeader title={t('tabs.env')} hint={t('env.hint')}>
        {rows !== null && (
          <Button
            variant="secondary"
            size="sm"
            compact
            onClick={() => {
              setRows((r) => [...(r ?? []), { key: '', value: '', shown: true }]);
              setAddedAt((n) => n + 1);
            }}
          >
            <Plus size={14} />
            {t('env.add')}
          </Button>
        )}
      </EmployeeTabHeader>
      <section className={SETTINGS_CARD_CLASS} aria-label={t('tabs.env')}>
        {rows === null && !error && <p className="px-4 py-3.5 text-13 text-[var(--text-secondary)]">{t('common.loading')}</p>}
        {rows === null && error && (
          <p role="alert" className="px-4 py-3.5 text-13 text-[var(--error-fg)]" title={error.raw || undefined}>
            {error.text}
          </p>
        )}
        {rows !== null && rows.length === 0 && <p className="px-4 py-3.5 text-13 text-[var(--text-secondary)]">{t('env.empty')}</p>}
        {rows !== null && rows.length > 0 && (
          <div ref={list} className="flex flex-col gap-2 px-4 py-3">
            {rows.map((row, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input
                  size="sm"
                  mono
                  value={row.key}
                  onChange={(v) => set(i, { key: v })}
                  placeholder="GITLAB_TOKEN"
                  ariaLabel={t('env.key')}
                  className="w-56 min-w-0 shrink"
                  inputClassName={FIELD_CLASS}
                />
                <Input
                  size="sm"
                  mono
                  type={row.shown ? 'text' : 'password'}
                  value={row.value}
                  onChange={(v) => set(i, { value: v })}
                  ariaLabel={t('env.value')}
                  className="min-w-0 flex-1"
                  inputClassName={FIELD_CLASS}
                />
                <Button
                  variant="secondary"
                  tone="quiet"
                  size="xs"
                  aria-label={row.shown ? t('env.hide') : t('env.show')}
                  onClick={() => set(i, { shown: !row.shown })}
                >
                  {row.shown ? <EyeOff size={13} /> : <Eye size={13} />}
                </Button>
                <Button
                  variant="secondary"
                  tone="quiet"
                  size="xs"
                  aria-label={t('env.remove')}
                  onClick={() => setRows((r) => (r ?? []).filter((_, j) => j !== i))}
                >
                  <Trash2 size={13} />
                </Button>
              </div>
            ))}
          </div>
        )}
        {rows !== null && (
          <div className="border-t border-[var(--settings-theme-card-border)] px-4 py-3">
            <SaveBar dirty={JSON.stringify(asMap(rows)) !== saved} busy={busy} saved={justSaved} error={error} onSave={() => void save()} />
          </div>
        )}
      </section>
    </div>
  );
}

function sshCopyErrorKey(error: unknown) {
  if (!(error instanceof TeamApiError)) return 'copyFailed';
  const { code, message } = error;
  if (code === 'team_solo_ssh_host_not_found') return 'missing';
  // The control plane wraps node errors as team_node_error and retains their detail.
  if (code === 'ssh_duplicate_id' || /host id already exists/i.test(message)) return 'copyDuplicate';
  if (code === 'host_key_unverified' || /host key (?:verification failed|(?:for .+ )?changed|unverified)/i.test(message)) return 'copyHostKey';
  if (code === 'ssh_auth_failed' || /all configured authentication methods failed/i.test(message)) return 'copyAuthFailed';
  if (/timed out while waiting for handshake/i.test(message)) return 'copyHandshakeTimeout';
  if (code === 'ssh_connect_failed' || /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND/i.test(message)) return 'copyConnectionFailed';
  return 'copyFailed';
}

export function SshTab({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation(['teamEmployees', 'common']);
  const call = useMemo(() => employeeSshCall(employee.id), [employee.id]);
  const [open, setOpen] = useState(false);
  const [pendingId, setPendingId] = useState('');
  const copying = useRef(false);

  const copyHost = async (id: string, refresh: () => Promise<void>) => {
    if (copying.current) return;
    copying.current = true;
    setPendingId(id);
    try {
      await call('ssh_host_add', { source_host_id: id });
      await refresh();
      setOpen(false);
      toast.success(t('common:settings.remoteControl.awbHosts.saved'));
    } catch (error) {
      toast.error(t(`common:teamSoloSsh.${sshCopyErrorKey(error)}`));
    } finally {
      copying.current = false;
      setPendingId('');
    }
  };

  return (
    <div className={TAB_BODY}>
      <AwbRemoteHostsSection
        call={call}
        allowBrowse={false}
        renderHeader={({ toggleManualAdd, hosts, loading, refresh }) => (
          <EmployeeTabHeader title={t('tabs.ssh')}>
            <DropdownMenu open={open} onOpenChange={setOpen}>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" size="md">
                  <Plus size={14} aria-hidden /> {t('common:settings.remote.button.add')}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-72 w-64 max-w-[calc(100vw-32px)] overflow-y-auto">
                <DropdownMenuItem disabled={!!pendingId} onSelect={toggleManualAdd}>
                  <Plus size={14} aria-hidden /> {t('common:teamSoloSsh.manualAdd')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t('common:teamSoloSsh.fromSolo')}</DropdownMenuLabel>
                <SoloSshMenuItems
                  existingIds={hosts.map((host) => host.id)}
                  loading={loading}
                  pendingId={pendingId}
                  onCopy={(id) => void copyHost(id, refresh)}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          </EmployeeTabHeader>
        )}
      />
    </div>
  );
}

function SoloSshMenuItems({ existingIds, loading, pendingId, onCopy }: {
  existingIds: string[];
  loading: boolean;
  pendingId: string;
  onCopy: (id: string) => void;
}) {
  const { t } = useTranslation();
  const { hosts, failed } = useSoloSshHosts();
  const available = hosts?.filter((host) => !existingIds.includes(host.id));
  if (loading || !available?.length) {
    const status = failed ? 'teamSoloSsh.loadFailed' : loading || !hosts
      ? 'settings.remoteControl.awbHosts.loading'
      : hosts.length ? 'teamSoloSsh.allAdded' : 'teamSoloSsh.empty';
    return <DropdownMenuItem disabled className="whitespace-normal">{t(status)}</DropdownMenuItem>;
  }
  return available.map((host) => (
    <DropdownMenuItem
      key={host.id}
      textValue={host.id}
      disabled={!!pendingId}
      onSelect={(event) => {
        event.preventDefault();
        onCopy(host.id);
      }}
      title={`${host.id} · ${host.user}@${host.host}:${host.port}`}
    >
      <Server size={14} className="shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{host.id}</span>
      {pendingId === host.id
        ? <span className="shrink-0 text-xs">{t('settings.remoteControl.awbHosts.testing')}</span>
        : <Copy size={14} className="shrink-0" aria-hidden />}
    </DropdownMenuItem>
  ));
}

/** 自动存的三页：设置 → 常规、设置 → 谁能用、能力 → 工具 */
export type SettingsPart = 'general' | 'access' | 'tools';

const PART_FIELDS: Record<SettingsPart, (keyof EmployeeDraft)[]> = {
  general: ['name', 'avatar', 'description', 'starters', 'engine', 'model', 'effort', 'max_concurrent'],
  access: ['access', 'access_members'],
  tools: ['memory_enabled', 'ssh_enabled', 'docs_enabled', 'host_enabled', 'allow_manage_employees'],
};

/** 这一页要存的字段；谁能用只有所有者能改，允许管理员工只有空间管理员能改 */
function settingsBody(draft: EmployeeDraft, part: SettingsPart, accessEditable: boolean, manageEditable: boolean): string {
  const all = draftPayload(draft);
  const keys = PART_FIELDS[part].filter(
    (k) => (accessEditable || (k !== 'access' && k !== 'access_members')) && (manageEditable || k !== 'allow_manage_employees'),
  );
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, all[k]])));
}

/**
 * 常规（身份、开场建议、引擎 / 模型 / 思考强度 / 并发）、谁能用、工具（记忆 / SSH / 文档 / 允许管理员工）各一页，只存本页字段。
 * 没有保存按钮，照 Multica 改完停手 0.65 秒自动存，离开输入框立刻存；页顶一行状态：保存中… / 已保存 / 报错。
 * 名称为空或重名时不存，名称框标红；这时离开页面或存失败时，由详情页问「放弃修改 / 继续编辑」，其余情况离开前会先把没存的补存。
 */
export function SettingsTab({
  part,
  employee,
  members,
  onSaved,
  onDirtyChange,
}: {
  part: SettingsPart;
  employee: TeamEmployee;
  members: SpaceMember[];
  onSaved: (e: TeamEmployee) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const editable = Boolean(employee.can_manage) && !employee.archived_at;
  const accessEditable = editable && Boolean(employee.is_owner);
  const manageEditable = editable && Boolean(employee.is_space_admin);
  const [draft, setDraft] = useState<EmployeeDraft>(() => draftOf(employee));
  const [error, setError] = useState<EmployeeError | null>(null);
  const [serverTaken, setServerTaken] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  // 对话空状态「自定义开场建议」带 `?focus=starters` 过来：滚到开场建议
  const startersRef = useRef<HTMLDivElement>(null);
  const [params] = useSearchParams();
  const focusStarters = params.get('focus') === 'starters';
  useEffect(() => {
    if (focusStarters) startersRef.current?.scrollIntoView({ block: 'center' });
  }, [focusStarters]);
  const nameTaken =
    useNameTaken(employee.space_id, draft.name, employee.id) || (!!serverTaken && sameName(serverTaken, draft.name));

  // 员工有了新版本（别的页签刚保存，或别处改了它）：只换掉没改过的字段，不冲掉还没保存的修改
  const prev = useRef(employee);
  const awaitingSave = useRef(false);
  const protectedFields = useRef(new Set<string>());
  useEffect(() => {
    const before = draftOf(prev.current) as unknown as Record<string, unknown>;
    const after = draftOf(employee) as unknown as Record<string, unknown>;
    prev.current = employee;
    setDraft((d) => {
      const cur = d as unknown as Record<string, unknown>;
      const next = { ...cur };
      for (const k of Object.keys(after)) {
        if (!protectedFields.current.has(k) && JSON.stringify(cur[k]) === JSON.stringify(before[k])) next[k] = after[k];
      }
      return next as unknown as EmployeeDraft;
    });
  }, [employee]);

  const patch = (p: Partial<EmployeeDraft>) => {
    if (awaitingSave.current) Object.keys(p).forEach((key) => protectedFields.current.add(key));
    setError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const body = settingsBody(draft, part, accessEditable, manageEditable);
  const latestBody = useRef(body);
  latestBody.current = body;
  const savedBody = settingsBody(draftOf(employee), part, accessEditable, manageEditable);
  const dirty = editable && body !== savedBody;
  const overLimit = identityTooLong(draft) || !concurrencyValid(draft.max_concurrent);
  const valid = part !== 'general' || (Boolean(draft.name.trim()) && !nameTaken && !overLimit && Boolean(draft.model));

  const { status, flush } = useAutoSave({
    value: body,
    savedValue: savedBody,
    enabled: editable && valid,
    onSave: async (json) => {
      setError(null);
      try {
        awaitingSave.current = true;
        const saved = await employeeApi.update(employee.id, JSON.parse(json));
        if (latestBody.current === json) {
          awaitingSave.current = false;
          protectedFields.current.clear();
          onSaved(saved);
        }
      } catch (e) {
        if (!isNameTaken(e)) {
          setError(employeeError(t, e));
        } else {
          setServerTaken(draft.name.trim());
          nameRef.current?.scrollIntoView({ block: 'center', behavior: teamScrollBehavior() });
          nameRef.current?.focus({ preventScroll: true });
        }
        throw e;
      }
    },
  });
  // 名称不合格或存失败时，没存的修改交给详情页的离开确认；其余情况离开页签时补存
  useReportDirty(dirty && (!valid || status === 'error'), onDirtyChange);
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => () => flushRef.current(), []);

  return (
    <div className={TAB_BODY} onBlur={flush}>
      <EmployeeTabHeader title={t(`tabs.${part}`)} hint={part === 'access' && !employee.is_owner ? t('access.ownerOnly') : undefined}>
        {editable && (
          <div className="flex min-h-5 items-center justify-end text-12 text-[var(--text-secondary)]" aria-live="polite">
            {error ? (
              <p role="alert" className="text-[var(--error-fg)]" title={error.raw || undefined}>
                {error.text}
              </p>
            ) : dirty && !valid ? (
              <span className="text-[var(--error-fg)]">
                {nameTaken ? t('settings.nameTaken') : !draft.name.trim() ? t('settings.needName') : overLimit ? t('settings.fixLimits') : t('settings.needModel')}
              </span>
            ) : status === 'saving' ? (
              <span role="status">{t('common.saving')}</span>
            ) : status === 'saved' ? (
              <span role="status" className="flex items-center gap-1">
                <Check size={13} />
                {t('common.saved')}
              </span>
            ) : null}
          </div>
        )}
      </EmployeeTabHeader>
      {part === 'general' && (
        <>
          <FormSection title={t('form.sectionIdentity')}>
            <IdentityFields value={draft} disabled={!editable} nameTaken={editable && nameTaken} nameRef={nameRef} onChange={patch} />
            <div ref={startersRef}>
              <Field label={t('form.starters')} hint={t('form.startersHint')} stack>
                {editable ? (
                  <StartersEditor value={draft.starters} onChange={(starters) => patch({ starters })} />
                ) : (
                  <p className="text-13 text-[var(--text-secondary)]">
                    {draft.starters.length ? draft.starters.map((s) => s.label).join(' · ') : t('detail.noStarters')}
                  </p>
                )}
              </Field>
            </div>
          </FormSection>
          <FormSection title={t('form.sectionRuntime')}>
            <RuntimeFields value={draft} disabled={!editable} onChange={patch} />
          </FormSection>
        </>
      )}
      {part === 'tools' && (
        <FormSection title={t('tabs.tools')} hideHeading>
          <ToolFields value={draft} disabled={!editable} onChange={patch} />
          <Field
            label={t('settings.manageEmployees')}
            hint={employee.is_space_admin ? t('settings.manageEmployeesHint') : t('settings.manageEmployeesAdminOnly')}
            toggle
          >
            <Switch
              checked={Boolean(draft.allow_manage_employees)}
              disabled={!manageEditable}
              onCheckedChange={(allow_manage_employees: boolean) => patch({ allow_manage_employees })}
              aria-label={t('settings.manageEmployees')}
            />
          </Field>
        </FormSection>
      )}
      {part === 'access' && (
        <FormSection title={t('form.access')} hideHeading>
          <AccessPicker
            access={draft.access}
            members={members}
            selected={draft.access_members}
            ownerId={employee.owner_id}
            disabled={!accessEditable}
            onChange={patch}
          />
        </FormSection>
      )}
    </div>
  );
}
