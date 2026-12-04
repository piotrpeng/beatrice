/**
 * McpServerDialog —— 自定义 MCP 服务器「新建 / 编辑」表单弹窗。
 *
 * 结构参照 CustomProviderDialog:显示名称 + transport(http/sse/stdio)分段,表单区随
 * transport 切换 —— http/sse 是端点 URL + 可选 bearer token + 可选请求头(增删行);
 * stdio 是本机命令 + 可选参数(一行一个)+ 可选环境变量(增删行,复用请求头同款 UI)。
 *
 * 「MCP id」内部句柄由显示名 slug 派生 + 去重,对用户隐藏(= agent 侧 mcpServers[name],
 * 不能含 . 或 /)。配置经 maker IPC 入 localDb;token 经 safeStorage 存(见 lib/customMcpServers)。
 * 编辑态回填后清空 token 会清除，回填前空值保留;id 不可改。颜色全走主题 token。
 *
 * 说明:token 和自定义请求头用于远程 HTTP MCP；SSE 配置仅 Claude 支持。stdio 没有鉴权概念,
 * 需要的密钥/口令走 env 字段,由用户自己决定放什么。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Plus, Sparkles, Trash2 } from 'lucide-react';
import * as Dialog from '@radix-ui/react-dialog';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Tip } from '@/components/ui/tooltip';
import { Textarea } from '@/components/ui/input';
import { SettingsTextInput } from './SettingsTextInput';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  createCustomMcpServer,
  readCustomMcpToken,
  updateCustomMcpServer,
} from '@/lib/customMcpServers';

import { MCP_TRANSPORTS, type CustomMcpConfig, type McpTransport } from '@/../shared/customMcp';

interface McpServerDialogProps {
  initial?: CustomMcpConfig;
  /** 已占用的全部 MCP id;新建自动生成 id 时避让。 */
  existingIds?: string[];
  onSaved: () => void;
  onClose: () => void;
}

interface HeaderRow {
  name: string;
  value: string;
  _key: number;
}

/**
 * 自定义 MCP id 统一前缀。内置 lizi MCP 命名为 `lizi_*` 与裸 `slack`;自定义 id 一律带
 * `custom_` 前缀,保证不会与内置 provider.name 撞车(Claude 按 name 映射配置、Codex 的
 * `mcp_servers.<name>` 是单一命名空间,撞名会覆盖内置)。前缀是对用户隐藏的内部句柄。
 */
const CUSTOM_ID_PREFIX = 'custom_';
// MAX_ID_LEN on server = 40; prefix = 7; reserve 3 chars for '-99' suffix → slug ≤ 30 chars
const MAX_SLUG_LEN = 40 - CUSTOM_ID_PREFIX.length - 3;
// 与主进程 custom-mcp-store.ts 的 stdio 字段上限一致(超限时主进程会整条拒绝)。
const MCP_MAX_COMMAND_LEN = 500;
const MCP_MAX_ARGS_COUNT = 64;
const MCP_MAX_ARG_LEN = 4000;

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  return s || 'mcp';
}
function uniqueId(name: string, existing: ReadonlySet<string>): string {
  const base = `${CUSTOM_ID_PREFIX}${slugify(name).slice(0, MAX_SLUG_LEN)}`;
  if (!existing.has(base)) return base;
  let i = 2;
  while (existing.has(`${base}-${i}`)) i += 1;
  return `${base}-${i}`;
}

export function McpServerDialog({ initial, existingIds, onSaved, onClose }: McpServerDialogProps) {
  const { t } = useTranslation();
  const editing = !!initial;

  const [name, setName] = useState(initial?.name ?? '');
  const [transport, setTransport] = useState<McpTransport>(initial?.transport ?? 'http');
  const [url, setUrl] = useState(initial?.url ?? '');
  const [token, setToken] = useState('');
  const [hasToken, setHasToken] = useState(false);
  const headerKeyRef = useRef(0);
  const [headers, setHeaders] = useState<HeaderRow[]>(() => {
    const initRows =
      initial && Object.keys(initial.headers ?? {}).length > 0
        ? Object.entries(initial.headers ?? {}).map(([n, v]) => ({ name: n, value: v }))
        : [{ name: '', value: '' }];
    return initRows.map((r) => ({ ...r, _key: headerKeyRef.current++ }));
  });
  const [command, setCommand] = useState(initial?.command ?? '');
  const [argsText, setArgsText] = useState((initial?.args ?? []).join('\n'));
  const envKeyRef = useRef(0);
  const [env, setEnv] = useState<HeaderRow[]>(() => {
    const initRows =
      initial && Object.keys(initial.env ?? {}).length > 0
        ? Object.entries(initial.env ?? {}).map(([n, v]) => ({ name: n, value: v }))
        : [{ name: '', value: '' }];
    return initRows.map((r) => ({ ...r, _key: envKeyRef.current++ }));
  });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const id = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const addHeaderRef = useRef<HTMLButtonElement>(null);
  const addEnvRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const [errors, setErrors] = useState<{ name?: string; url?: string; command?: string }>({});
  // 与主进程 custom-mcp-store 的 args 上限一致:按保存时的同一切分口径计算。
  const argsOverLimit = (() => {
    const lines = argsText.split('\n').map((a) => a.trim()).filter(Boolean);
    return lines.length > MCP_MAX_ARGS_COUNT || lines.some((a) => a.length > MCP_MAX_ARG_LEN);
  })();
  const close = () => {
    if (!savingRef.current) onClose();
  };

  // 编辑态:回填已存 token(让 token 框「能看」/可核对,据此点亮「已保存」徽标)。
  useEffect(() => {
    if (!editing || !initial) return;
    let cancelled = false;
    void (async () => {
      const k = await readCustomMcpToken(initial.id);
      if (cancelled) return;
      if (k) {
        setHasToken(true);
        setToken(k);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editing, initial]);

  const handleSave = useCallback(async () => {
    if (savingRef.current || argsOverLimit) return;
    const trimmedName = name.trim();
    const nextErrors: { name?: string; url?: string; command?: string } = {};
    if (!trimmedName) nextErrors.name = t('settings.mcp.errors.nameRequired');

    const trimmedUrl = url.trim();
    const trimmedCommand = command.trim();
    if (transport === 'stdio') {
      if (!trimmedCommand) nextErrors.command = t('settings.mcp.errors.commandRequired');
    } else {
      try {
        const u = new URL(trimmedUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
          nextErrors.url = t('settings.mcp.errors.urlInvalid');
      } catch {
        nextErrors.url = t('settings.mcp.errors.urlInvalid');
      }
    }
    setErrors(nextErrors);
    if (nextErrors.name || nextErrors.url || nextErrors.command) {
      const field = nextErrors.name ? 'name' : nextErrors.url ? 'url' : 'command';
      const invalid = document.getElementById(`${id}-${field}`);
      invalid?.focus();
      invalid?.scrollIntoView?.({ block: 'nearest' });
      return;
    }

    const configId =
      editing && initial ? initial.id : uniqueId(trimmedName, new Set(existingIds ?? []));

    let config: CustomMcpConfig;
    if (transport === 'stdio') {
      const args = argsText
        .split('\n')
        .map((a) => a.trim())
        .filter(Boolean);
      const envMap: Record<string, string> = {};
      for (const e of env) {
        const n = e.name.trim();
        if (n) envMap[n] = e.value.trim();
      }
      config = {
        id: configId,
        name: trimmedName,
        transport,
        command: trimmedCommand,
        args,
        env: envMap,
      };
    } else {
      const headerMap: Record<string, string> = {};
      for (const h of headers) {
        const n = h.name.trim();
        if (n) headerMap[n] = h.value.trim();
      }
      config = { id: configId, name: trimmedName, transport, url: trimmedUrl, headers: headerMap };
    }

    savingRef.current = true;
    setSaving(true);
    try {
      if (editing) {
        // clearToken=true：只有在 token 已加载（hasToken=true）且字段被清空时才撤销鉴权；
        // 若 token 字段为空但 hasToken=false（async 回填尚未完成），则保留已存 token。
        const clearToken = hasToken && !token.trim();
        const result = await updateCustomMcpServer(config, token, clearToken);
        toast.success(t(result.codexMcpRefreshed ? 'settings.mcp.toast.updated' : 'settings.mcp.toast.deferred'));
      } else {
        const result = await createCustomMcpServer(config, token);
        toast.success(t(result.codexMcpRefreshed ? 'settings.mcp.toast.created' : 'settings.mcp.toast.deferred'));
      }
      onSaved();
    } catch (e) {
      const ipc = extractIpcError(e);
      toast.error(ipc?.message ?? t('settings.mcp.toast.saveFailed'));
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    id,
    name,
    url,
    transport,
    token,
    hasToken,
    headers,
    command,
    argsText,
    argsOverLimit,
    env,
    editing,
    initial,
    existingIds,
    onSaved,
    t,
  ]);

  const tokenPlaceholder = hasToken
    ? t('settings.mcp.fields.tokenEditPlaceholder')
    : t('settings.mcp.fields.tokenPlaceholder');

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" />
        <Dialog.Content
          className={cn(
            'modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[88vh] w-[min(600px,calc(100vw-32px))] flex-col outline-none',
            '[&_button:focus-visible]:outline-none [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-[var(--focus-ring)]',
          )}
          onPointerDownOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            nameRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (savingRef.current || event.isComposing || event.keyCode === 229)
              event.preventDefault();
          }}
        >
          <div className="flex shrink-0 items-center gap-2.5 p-4">
            <Sparkles size={20} className="shrink-0 text-[var(--settings-section-title)]" />
            <Dialog.Title className="text-18 font-semibold text-[var(--settings-section-title)]">
              {editing ? t('settings.mcp.dialog.editTitle') : t('settings.mcp.dialog.createTitle')}
            </Dialog.Title>
          </div>
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-4 pb-2 pt-1">
            <Dialog.Description className="text-13 leading-relaxed text-[var(--settings-section-desc)]">
              {t('settings.mcp.dialog.desc')}
            </Dialog.Description>
            <FormField
              id={`${id}-name`}
              label={t('settings.mcp.fields.name')}
              required
              error={errors.name}
              reserveFeedback
            >
              {(control) => (
                <SettingsTextInput
                  {...control}
                  inputRef={nameRef}
                  surface="ivory"
                  value={name}
                  onChange={(value) => {
                    setName(value);
                    setErrors((prev) => ({ ...prev, name: undefined }));
                  }}
                  placeholder={t('settings.mcp.fields.namePlaceholder')}
                />
              )}
            </FormField>
            <fieldset className="flex min-w-0 flex-col gap-2">
              <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">
                {t('settings.mcp.fields.transport')}
              </legend>
              <div className="flex flex-wrap gap-2">
                {/*
                  transport 是紧凑互斥设置,走共享分段控件(DESIGN.md §4 Settings
                  segmented controls):单一 Tab 停靠点、方向键 / Home / End 与 RTL
                  键盘行为由控件自带,不再用独立 Button 自造第二套选中态(review P2)。
                */}
                <SegmentedControl
                  aria-label={t('settings.mcp.fields.transport')}
                  value={transport}
                  onValueChange={setTransport}
                  options={MCP_TRANSPORTS.map((tp) => ({
                    value: tp,
                    label: <span className="uppercase">{tp}</span>,
                  }))}
                />
              </div>
            </fieldset>

            {transport === 'sse' && (
              <p role="status" className="text-13 leading-relaxed text-[var(--text-secondary)]">
                {t('settings.mcp.sseClaudeOnly')}
              </p>
            )}
            {transport !== 'stdio' && (
              <div className="flex flex-col gap-4 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--surface)] p-4">
                <FormField
                  id={`${id}-url`}
                  label={t('settings.mcp.fields.url')}
                  required
                  error={errors.url}
                  reserveFeedback
                >
                  {(control) => (
                    <SettingsTextInput
                      {...control}
                      surface="ivory"
                      value={url}
                      onChange={(value) => {
                        setUrl(value);
                        setErrors((prev) => ({ ...prev, url: undefined }));
                      }}
                      placeholder={t('settings.mcp.fields.urlPlaceholder')}
                    />
                  )}
                </FormField>
                <FormField
                  id={`${id}-token`}
                  label={t('settings.mcp.fields.token')}
                  hint={t('settings.mcp.fields.tokenHelp')}
                  labelAction={
                    hasToken && (
                      <span className="flex items-center gap-1 rounded-full bg-[var(--settings-btn-secondary-bg)] px-2 py-0.5 text-11 font-medium text-[var(--settings-section-desc)]">
                        <Check size={11} />
                        {t('settings.mcp.fields.tokenSaved')}
                      </span>
                    )
                  }
                >
                  {(control) => (
                    <SettingsTextInput
                      {...control}
                      surface="ivory"
                      value={token}
                      onChange={setToken}
                      placeholder={tokenPlaceholder}
                      secret
                      secretTipContentClassName="z-[10001]"
                    />
                  )}
                </FormField>
                <fieldset className="flex min-w-0 flex-col gap-2">
                  <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">
                    {t('settings.mcp.fields.headers')}
                  </legend>
                  {headers.map((h, i) => (
                    <div key={h._key} className="flex min-w-0 items-center gap-2">
                      <FormField
                        id={`${id}-header-${h._key}-name`}
                        label={`${t('settings.mcp.fields.headerNamePlaceholder')} ${i + 1}`}
                        hideLabel
                        className="flex-1"
                      >
                        {(control) => (
                          <SettingsTextInput
                            {...control}
                            surface="ivory"
                            value={h.name}
                            onChange={(value) =>
                              setHeaders((prev) =>
                                prev.map((row) =>
                                  row._key === h._key ? { ...row, name: value } : row,
                                ),
                              )
                            }
                            placeholder={t('settings.mcp.fields.headerNamePlaceholder')}
                          />
                        )}
                      </FormField>
                      <FormField
                        id={`${id}-header-${h._key}-value`}
                        label={`${t('settings.mcp.fields.headerValuePlaceholder')} ${i + 1}`}
                        hideLabel
                        className="flex-1"
                      >
                        {(control) => (
                          <SettingsTextInput
                            {...control}
                            surface="ivory"
                            value={h.value}
                            onChange={(value) =>
                              setHeaders((prev) =>
                                prev.map((row) => (row._key === h._key ? { ...row, value } : row)),
                              )
                            }
                            placeholder={t('settings.mcp.fields.headerValuePlaceholder')}
                          />
                        )}
                      </FormField>
                      <Tip
                        text={t('settings.mcp.fields.removeRow')}
                        contentClassName="z-[10001]"
                      >
                        <Button
                          variant="secondary"
                          className="w-9 px-0"
                          size="lg"
                          aria-label={`${t('settings.mcp.fields.removeRow')} ${i + 1}`}
                          onClick={() => {
                            const next = headers[i + 1] ?? headers[i - 1];
                            setHeaders((prev) => prev.filter((row) => row._key !== h._key));
                            requestAnimationFrame(() => {
                              (next
                                ? document.getElementById(`${id}-header-${next._key}-name`)
                                : addHeaderRef.current
                              )?.focus();
                            });
                          }}
                        >
                          <Trash2 size={16} />
                        </Button>
                      </Tip>
                    </div>
                  ))}
                  <Button
                    ref={addHeaderRef}
                    variant="secondary"
                    className="gap-1.5 self-start"
                    onClick={() => {
                      const key = headerKeyRef.current++;
                      setHeaders((prev) => [...prev, { name: '', value: '', _key: key }]);
                      requestAnimationFrame(() =>
                        document.getElementById(`${id}-header-${key}-name`)?.focus(),
                      );
                    }}
                  >
                    <Plus size={14} />
                    {t('settings.mcp.fields.addHeader')}
                  </Button>
                </fieldset>
              </div>
            )}

            {transport === 'stdio' && (
              <div className="flex flex-col gap-4 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--surface)] p-4">
                <FormField
                  id={`${id}-command`}
                  label={t('settings.mcp.fields.command')}
                  required
                  hint={t('settings.mcp.fields.commandHelp')}
                  error={errors.command}
                  reserveFeedback
                >
                  {(control) => (
                    <SettingsTextInput
                      {...control}
                      surface="ivory"
                      value={command}
                      maxLength={MCP_MAX_COMMAND_LEN}
                      onChange={(value) => {
                        setCommand(value);
                        setErrors((prev) => ({ ...prev, command: undefined }));
                      }}
                      placeholder={t('settings.mcp.fields.commandPlaceholder')}
                    />
                  )}
                </FormField>
                <FormField
                  id={`${id}-args`}
                  label={t('settings.mcp.fields.args')}
                  hint={t('settings.mcp.fields.argsHelp')}
                  error={argsOverLimit ? t('settings.mcp.errors.argsTooLong') : undefined}
                >
                  {(control) => (
                    <Textarea
                      {...control}
                      surface="ivory"
                      value={argsText}
                      onChange={setArgsText}
                      placeholder={t('settings.mcp.fields.argsPlaceholder')}
                    />
                  )}
                </FormField>
                <fieldset className="flex min-w-0 flex-col gap-2">
                  <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">
                    {t('settings.mcp.fields.env')}
                  </legend>
                  {env.map((e, i) => (
                    <div key={e._key} className="flex min-w-0 items-center gap-2">
                      <FormField
                        id={`${id}-env-${e._key}-name`}
                        label={`${t('settings.mcp.fields.envNamePlaceholder')} ${i + 1}`}
                        hideLabel
                        className="flex-1"
                      >
                        {(control) => (
                          <SettingsTextInput
                            {...control}
                            surface="ivory"
                            value={e.name}
                            onChange={(value) =>
                              setEnv((prev) =>
                                prev.map((row) =>
                                  row._key === e._key ? { ...row, name: value } : row,
                                ),
                              )
                            }
                            placeholder={t('settings.mcp.fields.envNamePlaceholder')}
                          />
                        )}
                      </FormField>
                      <FormField
                        id={`${id}-env-${e._key}-value`}
                        label={`${t('settings.mcp.fields.envValuePlaceholder')} ${i + 1}`}
                        hideLabel
                        className="flex-1"
                      >
                        {(control) => (
                          <SettingsTextInput
                            {...control}
                            surface="ivory"
                            value={e.value}
                            onChange={(value) =>
                              setEnv((prev) =>
                                prev.map((row) => (row._key === e._key ? { ...row, value } : row)),
                              )
                            }
                            placeholder={t('settings.mcp.fields.envValuePlaceholder')}
                          />
                        )}
                      </FormField>
                      <Tip
                        text={t('settings.mcp.fields.removeRow')}
                        contentClassName="z-[10001]"
                      >
                        <Button
                          variant="secondary"
                          className="w-9 px-0"
                          size="lg"
                          aria-label={`${t('settings.mcp.fields.removeRow')} ${i + 1}`}
                          onClick={() => {
                            const next = env[i + 1] ?? env[i - 1];
                            setEnv((prev) => prev.filter((row) => row._key !== e._key));
                            requestAnimationFrame(() => {
                              (next
                                ? document.getElementById(`${id}-env-${next._key}-name`)
                                : addEnvRef.current
                              )?.focus();
                            });
                          }}
                        >
                          <Trash2 size={16} />
                        </Button>
                      </Tip>
                    </div>
                  ))}
                  <Button
                    ref={addEnvRef}
                    variant="secondary"
                    className="gap-1.5 self-start"
                    onClick={() => {
                      const key = envKeyRef.current++;
                      setEnv((prev) => [...prev, { name: '', value: '', _key: key }]);
                      requestAnimationFrame(() =>
                        document.getElementById(`${id}-env-${key}-name`)?.focus(),
                      );
                    }}
                  >
                    <Plus size={14} />
                    {t('settings.mcp.fields.addEnv')}
                  </Button>
                </fieldset>
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2.5 p-4">
            <Button
              variant="secondary"
              size="lg"
              disabled={saving}
              onClick={close}
              palette="confirmation"
            >
              {t('settings.mcp.cancel')}
            </Button>
            <Button
              variant="primary"
              size="lg"
              loading={saving}
              disabled={argsOverLimit}
              onClick={() => void handleSave()}
              palette="confirmation"
              className="min-w-[96px]"
            >
              {t('settings.mcp.save')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
