/**
 * Skill / 插件页的「添加」对话框（照 Multica 新建 skill 的方式选择）：先选方式，再进对应表单。
 * Skill：手动创建 / 从本地导入 / 从 URL 导入 / 从本机复制；插件没有手动创建。
 * 装到 Server 上当前账号的个人 HOME；同名时就地问「覆盖 / 取消」。「从本机复制」可多选，同名的汇总后一次选「全部覆盖 / 全部跳过」。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeft, ChevronRight, Download, FolderOpen, HardDrive, Plus, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';

type Kind = 'skill' | 'plugin';
type Agent = 'claude-code' | 'codex';
type Method = 'chooser' | 'manual' | 'local' | 'url' | 'machine';
type AddParams = Parameters<Window['electronAPI']['awb']['addPackage']>[0];
type LocalPackage = Awaited<ReturnType<Window['electronAPI']['awb']['listLocalPackages']>>[number];

/** 手动创建 Skill 时预填的 SKILL.md 骨架；结构由产品定，不随界面语言变。 */
const SKILL_TEMPLATE =
  '## 适用场景\n\n什么时候用这个 Skill。\n\n## 开始前检查\n\n- \n\n## 执行步骤\n\n1. \n\n## 交付形式\n\n结果以什么形式提交。\n\n## 何时停下确认\n\n遇到哪些情况先停下来问人。\n';

/** 两种 kind 的文案差异只在引擎名与 manifest 上，统一走 addPackage.* key。 */
function usePackageTexts(kind: Kind, agent?: Agent) {
  const { t } = useTranslation();
  const engine = agent === 'codex' ? 'Codex' : 'Claude Code';
  const manifest = agent === 'codex' ? '.codex-plugin/plugin.json' : '.claude-plugin/plugin.json';
  return {
    engine,
    noun: kind === 'skill' ? 'Skill' : t('addPackage.nounPlugin'),
    title: kind === 'skill'
      ? t('addPackage.skillTitle')
      : t('addPackage.pluginTitle', { engine }),
    subtitle: kind === 'skill'
      ? t('addPackage.skillSubtitle')
      : t('addPackage.pluginSubtitle', { engine }),
    local: kind === 'skill'
      ? t('addPackage.skillLocal')
      : t('addPackage.pluginLocal', { manifest }),
    url: kind === 'skill'
      ? t('addPackage.skillUrl')
      : t('addPackage.pluginUrl', { manifest }),
    urlHint: kind === 'skill'
      ? t('addPackage.skillUrlHint')
      : t('addPackage.pluginUrlHint'),
    urlPlaceholder: kind === 'skill'
      ? 'https://github.com/owner/repo/tree/main/skills/my-skill'
      : 'https://github.com/owner/repo/tree/main/plugins/my-plugin',
    machine: kind === 'skill'
      ? t('addPackage.skillMachine')
      : t('addPackage.pluginMachine', { engine }),
    machineBody: kind === 'skill'
      ? t('addPackage.skillMachineBody')
      : t('addPackage.pluginMachineBody', { engine }),
    machineEmpty: kind === 'skill'
      ? t('addPackage.skillMachineEmpty')
      : t('addPackage.pluginMachineEmpty', { engine }),
  };
}

export function AddPackageDialog({
  open,
  onOpenChange,
  kind,
  agent,
  onLocalImport,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: Kind;
  agent?: Agent;
  /** 「从本地导入」沿用页面原有的选文件夹 / 压缩包流程 */
  onLocalImport: (mode: 'folder' | 'file') => void;
  onAdded: () => void;
}) {
  const { t } = useTranslation();
  const [method, setMethod] = useState<Method>('chooser');
  const tx = usePackageTexts(kind, agent);
  const close = (next: boolean) => {
    if (!next) setMethod('chooser');
    onOpenChange(next);
  };
  const done = () => {
    close(false);
    onAdded();
  };
  const titles: Record<Exclude<Method, 'chooser'>, string> = {
    manual: t('addPackage.methodManual'),
    local: t('addPackage.methodLocal'),
    url: t('addPackage.methodUrl'),
    machine: t('addPackage.methodMachine'),
  };
  const form = { kind, agent, onDone: done, onChanged: onAdded, onCancel: () => close(false) };

  return (
    <Dialog.Root open={open} onOpenChange={close}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit max-h-[calc(100vh-64px)] w-[520px] max-w-[calc(100vw-32px)] overflow-auto p-5"
          style={WINDOW_NO_DRAG_STYLE}
          onPointerDownOutside={(e) => e.preventDefault()}
          {...(method === 'chooser' ? {} : { 'aria-describedby': undefined })}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="flex items-center gap-2 text-lg font-medium">
                {method !== 'chooser' && (
                  <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('addPackage.back')}
                    onClick={() => setMethod('chooser')}>
                    <ArrowLeft size={14} />
                  </Button>
                )}
                {method === 'chooser' ? tx.title : titles[method]}
              </Dialog.Title>
              {method === 'chooser' && (
                <Dialog.Description className="mt-1 text-14 text-[var(--text-secondary)]">
                  {tx.subtitle}
                </Dialog.Description>
              )}
            </div>
            <Dialog.Close asChild>
              <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('addPackage.close')}>
                <X size={14} />
              </Button>
            </Dialog.Close>
          </div>
          <div className="mt-5">
            {method === 'chooser' && (
              <Chooser
                items={[
                  ...(kind === 'skill'
                    ? [{ key: 'manual' as const, icon: <Plus size={16} />, hint: t('addPackage.manualHint') }]
                    : []),
                  { key: 'local', icon: <FolderOpen size={16} />, hint: tx.local },
                  { key: 'url', icon: <Download size={16} />, hint: tx.url },
                  { key: 'machine', icon: <HardDrive size={16} />, hint: tx.machine },
                ]}
                titles={titles}
                onPick={setMethod}
              />
            )}
            {method === 'manual' && <ManualForm {...form} />}
            {method === 'local' && (
              <>
                <p className="text-13 text-[var(--text-secondary)]">{tx.local}</p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button variant="secondary" size="sm" onClick={() => { close(false); onLocalImport('folder'); }}>
                    {t('addPackage.pickFolder')}
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => { close(false); onLocalImport('file'); }}>
                    {t('addPackage.pickZip')}
                  </Button>
                </div>
              </>
            )}
            {method === 'url' && <UrlForm {...form} hint={tx.urlHint} placeholder={tx.urlPlaceholder} />}
            {method === 'machine' && <MachineForm {...form} body={tx.machineBody} empty={tx.machineEmpty} />}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Chooser({ items, titles, onPick }: {
  items: { key: Exclude<Method, 'chooser'>; icon: ReactNode; hint: string }[];
  titles: Record<Exclude<Method, 'chooser'>, string>;
  onPick: (m: Method) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      {items.map(({ key, icon, hint }) => (
        <button
          key={key}
          type="button"
          onClick={() => onPick(key)}
          className="flex items-center gap-4 rounded-xl border border-[var(--border-default)] px-4 py-3.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--settings-btn-secondary-bg)] text-[var(--text-secondary)]">
            {icon}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="block text-15 font-medium leading-snug text-[var(--text-primary)]">{titles[key]}</span>
            <span className="block text-13 leading-snug text-[var(--text-secondary)]">{hint}</span>
          </span>
          <ChevronRight size={16} className="shrink-0 text-[var(--text-tertiary)]" />
        </button>
      ))}
    </div>
  );
}

interface FormProps {
  kind: Kind;
  agent?: Agent;
  onDone: () => void;
  /** 装上了东西但对话框还开着（有失败要看）时刷新列表 */
  onChanged: () => void;
  onCancel: () => void;
}

function ipcErrorText(e: unknown): string {
  return e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e);
}

/** 安装请求 + 同名处理：节点回同名时展示「覆盖 / 取消」，覆盖就带 overwrite 重发。 */
function useAdd({ kind, agent, onDone }: FormProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<{ name: string; params: AddParams } | null>(null);
  const noun = kind === 'skill' ? 'Skill' : t('addPackage.nounPlugin');

  const run = async (params: Omit<AddParams, 'kind' | 'agent'>, overwrite = false) => {
    const full: AddParams = { ...params, kind, ...(kind === 'plugin' ? { agent } : {}), overwrite };
    setBusy(true);
    setError('');
    setConflict(null);
    try {
      const res = await window.electronAPI.awb.addPackage(full);
      if (res.conflict) {
        setConflict({ name: res.name, params: full });
        return;
      }
      toast.success(t('addPackage.installed', { noun, name: res.name }));
      onDone();
    } catch (e) {
      setError(ipcErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const panel = conflict && (
    <div className="mt-3 flex flex-col gap-2 rounded-lg border border-[var(--border-default)] p-3" role="alert">
      <p className="text-13">
        {conflict.name
          ? t('addPackage.conflictOne', { noun, name: conflict.name })
          : t('addPackage.conflictMany', { noun, names: '' })}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="xs" variant="secondary" onClick={() => void run(conflict.params, true)}>{t('addPackage.overwrite')}</Button>
        <Button size="xs" variant="secondary" onClick={() => setConflict(null)}>{t('addPackage.cancel')}</Button>
      </div>
    </div>
  );
  return { run, busy, error, panel };
}

function Footer({ onCancel, submit, busy, disabled, label }: {
  onCancel: () => void; submit: () => void; busy: boolean; disabled: boolean; label: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-4 flex items-center justify-end gap-2">
      <Button type="button" variant="secondary" onClick={onCancel}>{t('addPackage.cancel')}</Button>
      <Button type="button" variant="primary" loading={busy} disabled={disabled || busy} onClick={submit}>
        {label}
      </Button>
    </div>
  );
}

function ErrorLine({ text }: { text: string }) {
  return text ? <p className="mt-3 text-13 text-[var(--error-fg)]" role="alert">{text}</p> : null;
}

function ManualForm(props: FormProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [content, setContent] = useState(SKILL_TEMPLATE);
  const add = useAdd(props);
  const validName = /^[a-z0-9][a-z0-9-]*$/.test(name.trim());
  return (
    <>
      <div className="flex flex-col gap-4">
        <FormField label={t('addPackage.fieldName')} hint={t('addPackage.fieldNameHint')}
          error={name.trim() && !validName ? t('addPackage.fieldNameError') : undefined}>
          {(control) => <Input {...control} autoFocus value={name} maxLength={128} onChange={setName} />}
        </FormField>
        <FormField label={t('addPackage.fieldDescription')} hint={t('addPackage.fieldDescriptionHint')}>
          {(control) => <Input {...control} value={description} maxLength={1024} onChange={setDescription} />}
        </FormField>
        <FormField label="SKILL.md">
          {(control) => (
            <Textarea {...control} className="min-h-60 font-mono text-12" value={content} onChange={setContent} />
          )}
        </FormField>
      </div>
      <ErrorLine text={add.error} />
      {add.panel}
      <Footer onCancel={props.onCancel} busy={add.busy} label={t('addPackage.submitCreate')}
        disabled={!validName || !description.trim() || !content.trim()}
        submit={() => void add.run({ source: 'manual', name: name.trim(), description: description.trim(), content })} />
    </>
  );
}

function UrlForm(props: FormProps & { hint: string; placeholder: string }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState('');
  const add = useAdd(props);
  return (
    <>
      <FormField label={t('addPackage.fieldUrl')} hint={props.hint}>
        {(control) => <Input {...control} autoFocus value={url} onChange={setUrl} placeholder={props.placeholder} />}
      </FormField>
      <ErrorLine text={add.error} />
      {add.panel}
      <Footer onCancel={props.onCancel} busy={add.busy} disabled={!url.trim()}
        label={add.busy ? t('addPackage.submitImporting') : t('addPackage.submitImport')}
        submit={() => void add.run({ source: 'url', url: url.trim() })} />
    </>
  );
}

interface CopyOutcome {
  installed: string[];
  conflicts: LocalPackage[];
  failed: { name: string; error: string }[];
}

function MachineForm(props: FormProps & { body: string; empty: string }) {
  const { t } = useTranslation();
  const { kind, agent, onDone, onChanged } = props;
  const noun = kind === 'skill' ? 'Skill' : t('addPackage.nounPlugin');
  const [list, setList] = useState<LocalPackage[] | null>(null);
  const [listError, setListError] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<LocalPackage[]>([]);
  const [failed, setFailed] = useState<CopyOutcome['failed']>([]);
  const [done, setDone] = useState<string[]>([]);

  useEffect(() => {
    let live = true;
    window.electronAPI.awb
      .listLocalPackages({ kind, ...(kind === 'plugin' ? { agent } : {}) })
      .then((items) => live && setList(items))
      .catch((e) => live && setListError(ipcErrorText(e)));
    return () => {
      live = false;
    };
  }, [kind, agent]);

  const allPicked = !!list?.length && picked.length === list.length;
  const toggle = (path: string) =>
    setPicked((cur) => (cur.includes(path) ? cur.filter((p) => p !== path) : [...cur, path]));

  // ponytail: 逐个装，一次一个；本机复制不走外网，量大了再并发
  const copy = async (items: LocalPackage[], overwrite: boolean): Promise<CopyOutcome> => {
    const out: CopyOutcome = { installed: [], conflicts: [], failed: [] };
    for (const item of items) {
      try {
        const res = await window.electronAPI.awb.addPackage({
          kind, ...(kind === 'plugin' ? { agent } : {}), source: 'local', path: item.path, overwrite,
        });
        if (res.conflict) out.conflicts.push(item);
        else out.installed.push(res.name || item.name);
      } catch (e) {
        out.failed.push({ name: item.name, error: ipcErrorText(e) });
      }
    }
    return out;
  };

  /** 一批跑完：有同名就停下来问；没有就收尾——全成功关对话框，有失败留着给人看。 */
  const settle = (installed: string[], nextConflicts: LocalPackage[], nextFailed: CopyOutcome['failed'], skipped = 0) => {
    setDone(installed);
    setConflicts(nextConflicts);
    setFailed(nextFailed);
    if (nextConflicts.length) return;
    // 只装了一个、没跳过也没失败时和其他添加方式一样提示「已安装」
    const summary = installed.length === 1 && !skipped && !nextFailed.length
      ? t('addPackage.installed', { noun, name: installed[0] })
      : [
        t('addPackage.copied', { count: installed.length, noun }),
        skipped ? t('addPackage.skippedCount', { count: skipped }) : '',
        nextFailed.length ? t('addPackage.failedCount', { count: nextFailed.length }) : '',
      ].filter(Boolean).join('，');
    if (nextFailed.length) {
      if (installed.length) {
        toast.success(summary);
        onChanged();
      }
      return;
    }
    toast.success(summary);
    onDone();
  };

  const run = async (items: LocalPackage[], overwrite: boolean, prev: string[] = [], prevFailed: CopyOutcome['failed'] = []) => {
    setBusy(true);
    try {
      const out = await copy(items, overwrite);
      settle([...prev, ...out.installed], out.conflicts, [...prevFailed, ...out.failed]);
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    const items = (list ?? []).filter((p) => picked.includes(p.path));
    setDone([]);
    setFailed([]);
    void run(items, false);
  };

  return (
    <>
      <p className="text-13 text-[var(--text-secondary)]">{props.body}</p>
      {list === null && !listError && <p className="mt-3 text-13 text-[var(--text-secondary)]">{t('addPackage.scanning')}</p>}
      {list && list.length === 0 && <p className="mt-3 text-13 text-[var(--text-secondary)]">{props.empty}</p>}
      {list && list.length > 0 && (
        <div className="mt-3 rounded-lg border border-[var(--border-default)]">
          <label className="flex cursor-pointer items-center gap-2 border-b border-[var(--border-default)] px-3 py-2">
            <input type="checkbox" checked={allPicked} disabled={busy}
              ref={(el) => {
                if (el) el.indeterminate = picked.length > 0 && !allPicked;
              }}
              onChange={() => setPicked(allPicked ? [] : list.map((p) => p.path))} />
            <span className="text-12 text-[var(--text-secondary)]">{t('addPackage.selectAll', { count: list.length })}</span>
          </label>
          <ul className="max-h-60 overflow-auto">
            {list.map((p) => (
              <li key={p.path}>
                <label className="flex cursor-pointer items-start gap-2 px-3 py-2 hover:bg-[var(--surface-hover)]">
                  <input type="checkbox" className="mt-1" checked={picked.includes(p.path)} disabled={busy}
                    onChange={() => toggle(p.path)} />
                  <span className="min-w-0">
                    <span className="block text-13 font-medium">{p.name}</span>
                    <span className="block truncate text-12 text-[var(--text-secondary)]">
                      {p.description ? `${p.description} · ` : ''}{p.source}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ErrorLine text={listError} />
      {failed.length > 0 && (
        <div className="mt-3 text-13 text-[var(--error-fg)]" role="alert">
          {failed.map((f) => <p key={f.name}>{f.name}：{f.error}</p>)}
        </div>
      )}
      {conflicts.length > 0 && (
        <div className="mt-3 flex flex-col gap-2 rounded-lg border border-[var(--border-default)] p-3" role="alert">
          <p className="text-13">
            {t('addPackage.conflictMany', {
              noun,
              names: conflicts.map((c) => `「${c.name}」`).join('、'),
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="xs" variant="secondary" disabled={busy}
              onClick={() => void run(conflicts, true, done, failed)}>{t('addPackage.overwriteAll')}</Button>
            <Button size="xs" variant="secondary" disabled={busy}
              onClick={() => settle(done, [], failed, conflicts.length)}>{t('addPackage.skipAll')}</Button>
          </div>
        </div>
      )}
      <Footer onCancel={props.onCancel} busy={busy} disabled={!picked.length || conflicts.length > 0}
        label={picked.length > 1 ? t('addPackage.submitCopyCount', { count: picked.length }) : t('addPackage.submitCopy')}
        submit={start} />
    </>
  );
}
