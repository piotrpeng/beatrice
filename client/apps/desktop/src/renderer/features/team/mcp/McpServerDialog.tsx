/**
 * 添加 / 编辑一条 MCP server（照 Multica agents/components/tabs/mcp-server-dialog.tsx）：「可视化配置」和「JSON」两个页签。
 * 可视化只表达 STDIO（命令、参数、环境变量）和 Streamable HTTP（地址、请求头），别的字段原样留着；表达不了的条目
 * （sse 等别的 type）只能用 JSON 改，免得保存时被改成 http。
 *
 * 数字员工详情和空间设置共用。空间库的配置只写不回读，所以 `replacementMode` 从空白开始、整条替换，名称在列表里另改。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { DialogHeader } from '../issues/DialogHeader';
import { TabIndicator } from '../components/motion';
import { MCP_NAME_RE, isRecord, mcpTransport } from './mcp';

type Mode = 'form' | 'json';
type Transport = 'stdio' | 'http';
type Pair = { key: string; value: string };
interface FormState {
  transport: Transport;
  command: string;
  args: string[];
  env: Pair[];
  url: string;
  headers: Pair[];
  extras: Record<string, unknown>;
}

const FORM_TYPES = new Set(['local', 'stdio', 'remote', 'http', 'streamable-http']);

const pairs = (value: unknown): Pair[] =>
  isRecord(value) ? Object.entries(value).flatMap(([key, v]) => (typeof v === 'string' ? [{ key, value: v }] : [])) : [];

const record = (list: Pair[]) => {
  const entries = list.map(({ key, value }) => [key.trim(), value] as const).filter(([key]) => key);
  return entries.length ? Object.fromEntries(entries) : undefined;
};

export function formFromConfig(config: Record<string, unknown>): FormState {
  const extras = { ...config };
  for (const key of ['type', 'command', 'args', 'env', 'url', 'headers']) delete extras[key];
  return {
    transport: mcpTransport(config) === 'stdio' ? 'stdio' : 'http',
    command: typeof config.command === 'string' ? config.command : '',
    args: Array.isArray(config.args) ? config.args.filter((a): a is string => typeof a === 'string') : [],
    env: pairs(config.env),
    url: typeof config.url === 'string' ? config.url : '',
    headers: pairs(config.headers),
    extras,
  };
}

export function configFromForm(form: FormState): Record<string, unknown> {
  const config: Record<string, unknown> = { ...form.extras };
  if (form.transport === 'stdio') {
    config.command = form.command.trim();
    if (form.args.length) config.args = form.args;
    const env = record(form.env);
    if (env) config.env = env;
  } else {
    config.type = 'http';
    config.url = form.url.trim();
    const headers = record(form.headers);
    if (headers) config.headers = headers;
  }
  return config;
}

/** 可视化能不能原样表达这条：显式 type 只认 stdio / http 那几个，没有 type 要有 command 或 url */
export function formCanExpress(config: Record<string, unknown>): boolean {
  const type = typeof config.type === 'string' ? config.type.trim().toLowerCase() : '';
  if (type) return FORM_TYPES.has(type);
  return config.command !== undefined || config.url !== undefined;
}

function parseJson(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: 'object' | 'target' | 'syntax' } {
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return { ok: false, error: 'object' };
    if (!value.command && !value.url) return { ok: false, error: 'target' };
    return { ok: true, value };
  } catch {
    return { ok: false, error: 'syntax' };
  }
}

const empty = (): FormState => ({ transport: 'stdio', command: '', args: [], env: [], url: '', headers: [], extras: {} });

export function McpServerDialog({
  open,
  server,
  existingNames,
  replacementMode = false,
  hideNameWhenEditing = false,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  /** 编辑的那条；`config` 为空（空间库）时按 `transport` 开对应的表单 */
  server: { name: string; config: Record<string, unknown>; transport: string } | null;
  existingNames: Set<string>;
  replacementMode?: boolean;
  hideNameWhenEditing?: boolean;
  onOpenChange: (open: boolean) => void;
  /** 失败时抛出，弹窗不关 */
  onSave: (name: string, config: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useTranslation('teamEmployees');
  const tabList = useRef<HTMLDivElement>(null);
  const [name, setName] = useState('');
  const [mode, setMode] = useState<Mode>('form');
  const [form, setForm] = useState<FormState>(empty);
  const [json, setJson] = useState('{}');
  const [saving, setSaving] = useState(false);
  const [attempted, setAttempted] = useState(false);

  useEffect(() => {
    if (!open) return;
    const config = replacementMode ? {} : (server?.config ?? {});
    setName(server?.name ?? '');
    setForm(!server ? empty() : Object.keys(config).length
      ? formFromConfig(config)
      : { ...empty(), transport: server.transport === 'stdio' ? 'stdio' : 'http' });
    setJson(JSON.stringify(config, null, 2));
    setMode(server && Object.keys(config).length && !formCanExpress(config) ? 'json' : 'form');
    setAttempted(false);
  }, [open, replacementMode, server]);

  const formAvailable = replacementMode || !server || !Object.keys(server.config).length || formCanExpress(server.config);
  const nameHidden = replacementMode || (hideNameWhenEditing && server !== null);
  const parsed = useMemo(() => parseJson(json), [json]);
  const keepsName = server !== null && name === server.name;
  const submitted = keepsName ? name : name.trim();
  const nameError = keepsName ? null
    : !submitted ? t('mcp.dialog.nameRequired')
      : !MCP_NAME_RE.test(submitted) ? t('mcp.dialog.nameInvalid')
        : existingNames.has(submitted) && submitted !== server?.name ? t('mcp.dialog.nameDuplicate') : null;
  const formError = form.transport === 'stdio'
    ? (form.command.trim() ? null : t('mcp.dialog.commandRequired'))
    : (form.url.trim() ? null : t('mcp.dialog.urlRequired'));
  const jsonError = parsed.ok ? null : t(`mcp.dialog.json_${parsed.error}`);

  const switchMode = (next: Mode) => {
    if (next === mode) return;
    if (next === 'json') setJson(JSON.stringify(configFromForm(form), null, 2));
    else if (parsed.ok) setForm(formFromConfig(parsed.value));
    setAttempted(false);
    setMode(next);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setAttempted(true);
    if (saving || nameError || (mode === 'form' ? formError : !parsed.ok)) return;
    const config = mode === 'form' ? configFromForm(form) : parsed.ok ? parsed.value : {};
    setSaving(true);
    try {
      await onSave(submitted, config);
      onOpenChange(false);
    } catch {
      // 调用方已经提示过，弹窗留着改
    } finally {
      setSaving(false);
    }
  };

  const title = replacementMode ? t('mcp.dialog.replaceTitle', { name: server?.name ?? '' })
    : server ? t('mcp.dialog.editTitle', { name: server.name }) : t('mcp.dialog.addTitle');
  const set = (patch: Partial<FormState>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[88vh] w-[600px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={title} subtitle={replacementMode ? t('mcp.dialog.replaceHint') : undefined} />
          <form className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-5 pt-2" noValidate onSubmit={(e) => void submit(e)}>
            {!nameHidden && (
              <FormField label={t('mcp.dialog.name')} hint={t('mcp.dialog.nameHint')} error={attempted ? nameError : null}>
                {(control) => <Input {...control} autoFocus mono value={name} onChange={setName} />}
              </FormField>
            )}
            <div ref={tabList} role="tablist" aria-label={t('mcp.dialog.mode')} className="relative flex gap-1 border-b border-[var(--border-default)]">
              {(['form', 'json'] as const).map((m) => (
                <button key={m} type="button" role="tab" aria-selected={mode === m} disabled={m === 'form' && !formAvailable}
                  onClick={() => switchMode(m)}
                  className={cn('-mb-px border-b-2 border-transparent px-2.5 py-2 text-13 text-[var(--text-secondary)] transition-colors disabled:opacity-40',
                    mode === m ? 'font-medium text-[var(--text-primary)]' : 'hover:text-[var(--text-primary)]')}>
                  {t(`mcp.dialog.${m}Tab`)}
                </button>
              ))}
              <TabIndicator list={tabList} active={mode} className="-bottom-px" />
            </div>
            {mode === 'json' ? (
              <FormField label={t('mcp.dialog.json')} hint={formAvailable ? undefined : t('mcp.dialog.jsonOnly')}
                error={attempted ? jsonError : null}>
                {(control) => (
                  <Textarea {...control} rows={12} value={json} onChange={setJson} className="font-mono text-12" spellCheck={false} />
                )}
              </FormField>
            ) : (
              <>
                <fieldset className="flex flex-col gap-2">
                  <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">{t('mcp.dialog.transport')}</legend>
                  <div className="grid grid-cols-2 gap-2">
                    {(['stdio', 'http'] as const).map((tr) => (
                      <button key={tr} type="button" aria-pressed={form.transport === tr} onClick={() => set({ transport: tr })}
                        className={cn('rounded-lg border px-3 py-2 text-left',
                          form.transport === tr ? 'border-[var(--text-primary)] bg-[var(--surface-hover)]' : 'border-[var(--border-default)]')}>
                        <span className="block text-13 font-medium">{t(`mcp.transport.${tr}`)}</span>
                      </button>
                    ))}
                  </div>
                </fieldset>
                {form.transport === 'stdio' ? (
                  <>
                    <FormField label={t('mcp.dialog.command')} hint={t('mcp.dialog.commandHint')} error={attempted ? formError : null}>
                      {(control) => <Input {...control} mono value={form.command} placeholder="npx" onChange={(command) => set({ command })} />}
                    </FormField>
                    <ListField label={t('mcp.dialog.args')} addLabel={t('mcp.dialog.addArg')}
                      onAdd={() => set({ args: [...form.args, ''] })}>
                      {form.args.map((arg, i) => (
                        <Row key={i} removeLabel={t('mcp.dialog.removeArg')} onRemove={() => set({ args: form.args.filter((_, j) => j !== i) })}>
                          <Input mono className="min-w-0 flex-1" value={arg} ariaLabel={t('mcp.dialog.args')}
                            onChange={(v) => set({ args: form.args.map((a, j) => (j === i ? v : a)) })} />
                        </Row>
                      ))}
                    </ListField>
                    <PairsField label={t('mcp.dialog.env')} keyLabel={t('mcp.dialog.envKey')}
                      addLabel={t('mcp.dialog.addEnv')} removeLabel={t('mcp.dialog.removeEnv')} value={form.env} onChange={(env) => set({ env })} />
                  </>
                ) : (
                  <>
                    <FormField label={t('mcp.dialog.url')} error={attempted ? formError : null}>
                      {(control) => (
                        <Input {...control} mono value={form.url} placeholder="https://" onChange={(url) => set({ url })} />
                      )}
                    </FormField>
                    <PairsField label={t('mcp.dialog.headers')} keyLabel={t('mcp.dialog.headerKey')}
                      addLabel={t('mcp.dialog.addHeader')} removeLabel={t('mcp.dialog.removeHeader')} value={form.headers}
                      onChange={(headers) => set({ headers })} />
                  </>
                )}
              </>
            )}
            <div className="mt-1 flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={saving}>{t('common.cancel')}</Button>
              </Dialog.Close>
              <Button type="submit" variant="cta" loading={saving}>
                {replacementMode ? t('mcp.dialog.replace') : server ? t('mcp.dialog.save') : t('mcp.dialog.add')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ListField({ label, addLabel, onAdd, children }: {
  label: string;
  addLabel: string;
  onAdd: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="text-13 font-medium text-[var(--settings-section-title)]">{label}</div>
      {children}
      <div>
        <Button type="button" size="xs" variant="secondary" compact onClick={onAdd}>
          <Plus size={13} />
          {addLabel}
        </Button>
      </div>
    </div>
  );
}

function Row({ removeLabel, onRemove, children }: { removeLabel: string; onRemove: () => void; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      {children}
      <Button type="button" size="xs" variant="secondary" tone="quiet" compact aria-label={removeLabel} onClick={onRemove}>
        <Trash2 size={13} />
      </Button>
    </div>
  );
}

function PairsField({ label, keyLabel, addLabel, removeLabel, value, onChange }: {
  label: string;
  keyLabel: string;
  addLabel: string;
  removeLabel: string;
  value: Pair[];
  onChange: (value: Pair[]) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const update = (i: number, patch: Partial<Pair>) => onChange(value.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  return (
    <ListField label={label} addLabel={addLabel} onAdd={() => onChange([...value, { key: '', value: '' }])}>
      {value.map((pair, i) => (
        <Row key={i} removeLabel={removeLabel} onRemove={() => onChange(value.filter((_, j) => j !== i))}>
          <Input mono className="min-w-0 flex-1" value={pair.key} ariaLabel={keyLabel} placeholder={keyLabel}
            onChange={(key) => update(i, { key })} />
          <Input mono className="min-w-0 flex-1" value={pair.value} ariaLabel={t('mcp.dialog.value')} placeholder={t('mcp.dialog.value')}
            onChange={(v) => update(i, { value: v })} />
        </Row>
      ))}
    </ListField>
  );
}
