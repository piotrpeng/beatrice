/**
 * 新建 Skill（照 Multica create-skill-dialog）：右上角 ×、标题下一句说明，先选方式——手动创建 / 从本机导入（文件夹或 .zip / .skill）/
 * 从 URL 导入（GitHub、Skills.sh、ClawHub）/ 从本机复制 / 从 Solo 复制 / 从数字员工工位复制。导入撞名时就地给出
 * 覆盖（仅创建者）/ 另存为新名称 / 跳过；两种复制可多选，撞名的攒到一起一次处理。手动创建撞名时报错写在名称框下并标红；SKILL.md 清空时「创建」旁写明原因。
 * 字号三级：标题 18px、选项名 15px 中粗、说明 13px。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Download, FolderOpen, HardDrive, Laptop, Plus, User, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { notifySkippedDirs } from '@/lib/folderSkippedDirsNotice';

import { decodeTeamError, teamApi } from '../api';
import { ActorField, actorOption } from '../components/ActorField';
import { LengthLimit, overLength } from '../components/LengthLimit';
import { teamQueryClient } from '../query/client';
import { employeeListOptions } from '../query/queries';
import { useSpace } from '../spaces/useSpace';
import {
  conflictOf,
  readFileBase64,
  skillErrorText,
  type ExistingSkill,
  type ImportResult,
  type OnConflict,
  type TeamSkillDetail,
} from './skills';

export type SkillCreateMethod = 'manual' | 'local' | 'url' | 'machine' | 'solo' | 'employee';
type Method = 'chooser' | SkillCreateMethod;

export const SKILL_CREATE_METHODS = [
  { key: 'manual', icon: Plus },
  { key: 'local', icon: FolderOpen },
  { key: 'url', icon: Download },
  { key: 'machine', icon: Laptop },
  { key: 'solo', icon: User },
  { key: 'employee', icon: HardDrive },
] as const;

interface EmployeeLite {
  id: string;
  name: string;
  owner_id: string;
}

interface LocalSkill {
  name: string;
  description: string;
  provider: string;
  path: string;
}

const SKILL_NAME_MAX = 128;

export function CreateSkillDialog({
  open,
  onOpenChange,
  spaceId,
  onCreated,
  initialMethod = 'chooser',
}: {
  open: boolean;
  initialMethod?: Method;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  onCreated: (skill: TeamSkillDetail) => void;
}) {
  const { t } = useTranslation('teamSkills');
  const [method, setMethod] = useState<Method>(initialMethod);
  const close = (next: boolean) => {
    if (!next) setMethod(initialMethod);
    onOpenChange(next);
  };
  /** 多选复制成功不止一个时不带 skill：只关对话框，留在列表页 */
  const done = (skill?: TeamSkillDetail) => {
    close(false);
    if (skill) onCreated(skill);
  };
  const props = { spaceId, onDone: done, onCancel: () => close(false) };

  return (
    <Dialog.Root open={open} onOpenChange={close}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit max-h-[calc(100vh-64px)] w-[520px] max-w-[calc(100vw-32px)] overflow-auto p-5"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="flex items-center gap-2 text-lg font-medium">
                {method !== 'chooser' && (
                  <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('create.back')}
                    onClick={() => setMethod('chooser')}>
                    <ArrowLeft size={14} />
                  </Button>
                )}
                {t(method === 'chooser' ? 'create.title' : `create.${method}.title`)}
              </Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('create.close')}>
                <X size={14} />
              </Button>
            </Dialog.Close>
          </div>
          <div className="mt-5">
            {method === 'chooser' && <Chooser onPick={setMethod} />}
            {method === 'manual' && <ManualForm {...props} />}
            {method === 'local' && <LocalForm {...props} />}
            {method === 'url' && <UrlForm {...props} />}
            {method === 'machine' && <MachineForm {...props} />}
            {method === 'solo' && <SoloForm {...props} />}
            {method === 'employee' && <EmployeeForm {...props} />}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Chooser({ onPick }: { onPick: (m: Method) => void }) {
  const { t } = useTranslation('teamSkills');
  return (
    <div className="flex flex-col gap-3">
      {SKILL_CREATE_METHODS.map(({ key, icon: Icon }) => (
        <button
          key={key}
          type="button"
          onClick={() => onPick(key)}
          className="flex items-center gap-4 rounded-xl border border-[var(--border-default)] px-4 py-3.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--settings-btn-secondary-bg)] text-[var(--text-secondary)]">
            <Icon size={16} />
          </span>
          <span className="min-w-0 flex-1 text-15 font-medium leading-snug text-[var(--text-primary)]">{t(`create.${key}.title`)}</span>
          <ChevronRight size={16} className="shrink-0 text-[var(--text-tertiary)]" />
        </button>
      ))}
    </div>
  );
}

interface FormProps {
  spaceId: string;
  onDone: (skill?: TeamSkillDetail) => void;
  onCancel: () => void;
}

function Footer({ onCancel, submit, busy, disabled, label, reason }: {
  onCancel: () => void; submit: () => void; busy: boolean; disabled: boolean; label: string;
  /** 按钮为什么点不了，写在按钮左边 */
  reason?: string;
}) {
  const { t } = useTranslation('teamSkills');
  return (
    <div className="mt-4 flex items-center justify-end gap-2">
      {reason && <span className="mr-auto text-12 text-[var(--text-tertiary)]">{reason}</span>}
      <Button type="button" variant="secondary" onClick={onCancel}>{t('common.cancel')}</Button>
      <Button type="button" variant="primary" loading={busy} disabled={disabled || busy} onClick={submit}>
        {label}
      </Button>
    </div>
  );
}

function ErrorLine({ text }: { text: string }) {
  return text ? <p className="mt-3 text-13 text-[var(--error-fg)]" role="alert">{text}</p> : null;
}

function ManualForm({ spaceId, onDone, onCancel }: FormProps) {
  const { t } = useTranslation('teamSkills');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  // 照 Multica 文档预填 SKILL.md 该写的几项，空着建不了
  const [content, setContent] = useState(() => t('create.manual.template'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [nameError, setNameError] = useState('');

  const submit = async () => {
    setBusy(true);
    setError('');
    setNameError('');
    try {
      const skill = await teamApi.post<TeamSkillDetail>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/skills`, {
        name: name.trim(), description: description.trim(), content,
      });
      toast.success(t('create.manual.created'));
      onDone(skill);
    } catch (e) {
      // 撞名写在名称框下面，其他错误写在底部
      if (decodeTeamError(e).code === 'team_skill_name_taken') setNameError(skillErrorText(t, e));
      else setError(skillErrorText(t, e));
      setBusy(false);
    }
  };
  const emptyContent = !content.trim();
  // 与服务端 skills.py 的 MAX_NAME 一致；超了不截断，写明字数并禁用创建
  const nameTooLong = overLength(name, SKILL_NAME_MAX);

  return (
    <>
      <div className="flex flex-col gap-4">
        <FormField label={t('fields.name')} error={nameError || (nameTooLong ? t('fields.nameTooLong', { max: SKILL_NAME_MAX }) : undefined)}>
          {(control) => (
            <Input {...control} autoFocus value={name} onChange={(v) => {
              setName(v);
              setNameError('');
            }} />
          )}
        </FormField>
        <LengthLimit value={name} max={SKILL_NAME_MAX} />
        <FormField label={t('fields.description')}>
          {(control) => <Input {...control} value={description} onChange={setDescription} />}
        </FormField>
        <FormField label={t('fields.content')}>
          {(control) => (
            <Textarea {...control} className="min-h-60 font-mono text-12" value={content} onChange={setContent}
              placeholder={t('create.manual.contentPlaceholder')} />
          )}
        </FormField>
      </div>
      <ErrorLine text={error} />
      <Footer onCancel={onCancel} submit={() => void submit()} busy={busy} disabled={!name.trim() || emptyContent || nameTooLong || !!nameError}
        label={t('create.manual.submit')} reason={emptyContent ? t('create.manual.contentRequired') : undefined} />
    </>
  );
}

/** 导入请求 + 撞名处理：撞名时展示已有 skill 和三种处理方式，选了就带 on_conflict 重发。 */
function useImport(spaceId: string, onDone: FormProps['onDone']) {
  const { t } = useTranslation('teamSkills');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<{ existing: ExistingSkill; retry: (c: OnConflict) => void } | null>(null);

  const run = async (path: string, body: Record<string, unknown>, onConflict: OnConflict = 'fail') => {
    setBusy(true);
    setError('');
    setConflict(null);
    try {
      const result = await teamApi.post<ImportResult>(
        `/team/v1/spaces/${encodeURIComponent(spaceId)}/skills/${path}`, { ...body, on_conflict: onConflict });
      if (result.status === 'skipped' || !result.skill) {
        toast.success(t('import.skipped'));
        setBusy(false);
        return;
      }
      toast.success(t(result.status === 'updated' ? 'import.updated' : 'import.created', { name: result.skill.name }));
      onDone(result.skill);
    } catch (e) {
      const existing = conflictOf(e);
      if (existing) setConflict({ existing, retry: (c) => void run(path, body, c) });
      else setError(skillErrorText(t, e));
      setBusy(false);
    }
  };

  const panel = conflict && (
    <div className="mt-3 flex flex-col gap-2 rounded-lg border border-[var(--border-default)] p-3" role="alert">
      <p className="text-13">{t('import.conflict', { name: conflict.existing.name })}</p>
      <div className="flex flex-wrap gap-2">
        {conflict.existing.can_overwrite && (
          <Button size="xs" variant="secondary" onClick={() => conflict.retry('overwrite')}>
            {t('import.overwrite')}
          </Button>
        )}
        <Button size="xs" variant="secondary" onClick={() => conflict.retry('rename')}>{t('import.rename')}</Button>
        <Button size="xs" variant="secondary" onClick={() => conflict.retry('skip')}>{t('import.skip')}</Button>
      </div>
      {!conflict.existing.can_overwrite && <p className="text-12 text-muted-foreground">{t('import.overwriteHint')}</p>}
    </div>
  );
  return { run, busy, error, panel };
}

type LocalSelection = { key: string; name: string; file?: File; folder?: string };

function LocalForm({ spaceId, onDone, onCancel }: FormProps) {
  const { t } = useTranslation('teamSkills');
  const input = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<LocalSelection[]>([]);
  const [pickError, setPickError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectionId, setSelectionId] = useState(0);
  const blobs = useRef(new Map<string, string>());
  const items = useMemo(() => selection.map(({ key, name }) => ({ key, name, sub: '' })), [selection]);

  const pickFolders = async () => {
    try {
      const { canceled, paths } = await window.electronAPI.showOpenDirectoryDialog(true);
      if (canceled || !paths?.length) return;
      setPickError('');
      blobs.current.clear();
      setSelectionId((id) => id + 1);
      setSelection([...new Set(paths)].map((folder) => ({
        key: folder,
        folder,
        name: folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder,
      })));
    } catch (error) {
      setPickError(skillErrorText(t, error));
    }
  };

  const importOne = async (key: string, onConflict: OnConflict) => {
    const selected = selection.find((item) => item.key === key);
    if (!selected) throw new Error(t('create.local.none'));
    let blobId = blobs.current.get(key);
    if (!blobId) {
      if (selected.folder) {
        try {
          const { blob, skippedDirs } = await window.electronAPI.team.uploadFolder(spaceId, selected.folder);
          notifySkippedDirs(skippedDirs, t);
          blobId = (blob as { id: string }).id;
        } catch (error) {
          throw decodeTeamError(error);
        }
      } else if (selected.file) {
        const uploaded = await teamApi.upload<{ id: string }>(spaceId, {
          filename: selected.file.name, contentType: 'application/zip', base64: await readFileBase64(selected.file),
        });
        blobId = uploaded.id;
      }
      if (!blobId) throw new Error(t('create.local.none'));
      blobs.current.set(key, blobId);
    }
    return teamApi.post<ImportResult>('/team/v1/spaces/' + encodeURIComponent(spaceId) + '/skills/import',
      { blob_id: blobId, on_conflict: onConflict });
  };

  return (
    <>
      <input ref={input} type="file" accept=".zip,.skill" multiple disabled={busy} className="hidden" data-testid="skill-archive-input"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length === 0) return;
          setPickError('');
          blobs.current.clear();
          setSelectionId((id) => id + 1);
          setSelection(files.map((file, index) => ({ key: String(index), name: file.name, file })));
        }} />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void pickFolders()}>
          {t('create.local.chooseFolder')}
        </Button>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => input.current?.click()}>
          {t('create.local.choose')}
        </Button>
      </div>
      <BatchCopy key={selectionId} items={items} onBusyChange={setBusy} listError={pickError}
        empty={t('create.local.none')} submitLabel={t('create.local.submit')}
        submitManyLabel={(count) => t('create.local.submitMany', { count })}
        selectAllByDefault importOne={importOne} onDone={onDone} onCancel={onCancel} />
    </>
  );
}

function UrlForm({ spaceId, onDone, onCancel }: FormProps) {
  const { t } = useTranslation('teamSkills');
  const [url, setUrl] = useState('');
  const imp = useImport(spaceId, onDone);
  return (
    <>
      <FormField label={t('create.url.label')} hint={t('create.url.supported')}>
        {(control) => (
          <Input {...control} autoFocus value={url} onChange={setUrl}
            placeholder="https://github.com/owner/repo/tree/main/skills/my-skill" />
        )}
      </FormField>
      <ErrorLine text={imp.error} />
      {imp.panel}
      <Footer onCancel={onCancel} submit={() => void imp.run('import', { url: url.trim() })} busy={imp.busy}
        disabled={!url.trim()} label={imp.busy ? t('create.url.importing') : t('create.url.submit')} />
    </>
  );
}

/** 勾选列表里的一项；key 交回 importOne 去导入 */
interface PickItem {
  key: string;
  name: string;
  sub: string;
}

interface Imported {
  skill: TeamSkillDetail;
  status: ImportResult['status'];
}

/**
 * 多选复制（照 Multica 运行时导入：勾选 / 全选、逐个导入）。同名的先攒起来，一批跑完一次选
 * 全部覆盖（都得是自己建的）/ 全部另存为新名称 / 全部跳过。全部成功就关；有失败留着给人看，列表靠 skill:* 事件自己刷新。
 */
function BatchCopy({ items, listError, empty, submitLabel, importOne, onDone, onCancel, selectAllByDefault = false, onBusyChange, submitManyLabel }: {
  items: PickItem[] | null;
  listError: string;
  empty: string;
  submitLabel: string;
  selectAllByDefault?: boolean;
  onBusyChange?: (busy: boolean) => void;
  submitManyLabel?: (count: number) => string;
  importOne: (key: string, onConflict: OnConflict) => Promise<ImportResult>;
  onDone: FormProps['onDone'];
  onCancel: () => void;
}) {
  const { t } = useTranslation('teamSkills');
  const [picked, setPicked] = useState<string[]>(() => selectAllByDefault ? (items ?? []).map((item) => item.key) : []);
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<{ item: PickItem; existing: ExistingSkill }[]>([]);
  const [failed, setFailed] = useState<{ name: string; error: string }[]>([]);
  const [done, setDone] = useState<Imported[]>([]);
  const [skipped, setSkipped] = useState(0);

  useEffect(() => setPicked(selectAllByDefault ? (items ?? []).map((item) => item.key) : []), [items, selectAllByDefault]);

  const all = items ?? [];
  const allPicked = all.length > 0 && picked.length === all.length;
  const toggle = (key: string) => setPicked((cur) => (cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]));

  const settle = (nextDone: Imported[], nextConflicts: typeof conflicts, nextFailed: typeof failed, nextSkipped: number) => {
    setDone(nextDone);
    setConflicts(nextConflicts);
    setFailed(nextFailed);
    setSkipped(nextSkipped);
    if (nextConflicts.length) return;
    const only = nextDone.length === 1 && !nextSkipped && !nextFailed.length ? nextDone[0] : undefined;
    const summary = only
      ? t(only.status === 'updated' ? 'import.updated' : 'import.created', { name: only.skill.name })
      : [
          t('copy.summary', { count: nextDone.length }),
          nextSkipped ? t('copy.skipped', { count: nextSkipped }) : '',
          nextFailed.length ? t('copy.failed', { count: nextFailed.length }) : '',
        ].filter(Boolean).join(t('copy.sep'));
    if (nextFailed.length) {
      if (nextDone.length) toast.success(summary);
      return;
    }
    toast.success(summary);
    onDone(only?.skill);
  };

  // ponytail: 逐个导入，一次一个；量大了再并发
  const run = async (list: PickItem[], onConflict: OnConflict, prevDone: Imported[] = [], prevFailed: typeof failed = [],
    prevSkipped = 0) => {
    setBusy(true);
    onBusyChange?.(true);
    const nextDone = [...prevDone];
    const nextFailed = [...prevFailed];
    const nextConflicts: typeof conflicts = [];
    let nextSkipped = prevSkipped;
    try {
      for (const item of list) {
        try {
          const res = await importOne(item.key, onConflict);
          if (res.status === 'skipped' || !res.skill) nextSkipped += 1;
          else nextDone.push({ skill: res.skill, status: res.status });
        } catch (e) {
          const existing = conflictOf(e);
          if (existing) nextConflicts.push({ item, existing });
          else nextFailed.push({ name: item.name, error: skillErrorText(t, e) });
        }
      }
      settle(nextDone, nextConflicts, nextFailed, nextSkipped);
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  const start = () => void run(all.filter((i) => picked.includes(i.key)), 'fail');
  const resolve = (c: OnConflict) => void run(conflicts.map((x) => x.item), c, done, failed, skipped);
  const canOverwrite = conflicts.every((c) => c.existing.can_overwrite);

  return (
    <>
      {items && items.length === 0 && <p className="mt-3 text-13 text-muted-foreground">{empty}</p>}
      {items && items.length > 0 && (
        <div className="mt-3 rounded-lg border border-[var(--border-default)]">
          <label className="flex cursor-pointer items-center gap-2 border-b border-[var(--border-default)] px-3 py-2">
            <input type="checkbox" checked={allPicked} disabled={busy}
              ref={(el) => {
                if (el) el.indeterminate = picked.length > 0 && !allPicked;
              }}
              onChange={() => setPicked(allPicked ? [] : all.map((i) => i.key))} />
            <span className="text-12 text-muted-foreground">{t('copy.selectAll', { count: all.length })}</span>
          </label>
          <ul className="max-h-60 overflow-auto">
            {items.map((s) => (
              <li key={s.key}>
                <label className="flex cursor-pointer items-start gap-2 px-3 py-2 hover:bg-[var(--surface-hover)]">
                  <input type="checkbox" className="mt-1" checked={picked.includes(s.key)} disabled={busy}
                    onChange={() => toggle(s.key)} />
                  <span className="min-w-0">
                    <span className="block text-13 font-medium">{s.name}</span>
                    <span className="block truncate text-12 text-muted-foreground">{s.sub}</span>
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
          <p className="text-13">{t('copy.conflict', { names: conflicts.map((c) => `「${c.existing.name}」`).join('、') })}</p>
          <div className="flex flex-wrap gap-2">
            {canOverwrite && (
              <Button size="xs" variant="secondary" disabled={busy} onClick={() => resolve('overwrite')}>
                {t('copy.overwriteAll')}
              </Button>
            )}
            <Button size="xs" variant="secondary" disabled={busy} onClick={() => resolve('rename')}>{t('copy.renameAll')}</Button>
            <Button size="xs" variant="secondary" disabled={busy}
              onClick={() => settle(done, [], failed, skipped + conflicts.length)}>
              {t('copy.skipAll')}
            </Button>
          </div>
          {!canOverwrite && <p className="text-12 text-muted-foreground">{t('copy.overwriteHint')}</p>}
        </div>
      )}
      <Footer onCancel={onCancel} busy={busy} disabled={!picked.length || conflicts.length > 0} submit={start}
        label={picked.length > 1 ? (submitManyLabel?.(picked.length) ?? t('copy.submitMany', { count: picked.length })) : submitLabel} />
    </>
  );
}

/** 从这台电脑的 Skill 目录复制：main 扫目录，选中的文件夹打成 zip 传成 blob 再走导入。 */
function MachineForm({ spaceId, onDone, onCancel }: FormProps) {
  const { t } = useTranslation('teamSkills');
  const [items, setItems] = useState<PickItem[] | null>(null);
  const [listError, setListError] = useState('');
  const blobs = useRef(new Map<string, string>());

  useEffect(() => {
    let live = true;
    window.electronAPI.awb
      .listLocalPackages({ kind: 'skill' })
      .then((list) => live && setItems(list.map((s) => ({
        key: s.path, name: s.name, sub: [s.description, s.source].filter(Boolean).join(' · '),
      }))))
      .catch((e) => live && setListError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, []);

  // 撞名重发时复用已经传上去的 blob
  const importOne = async (folder: string, onConflict: OnConflict) => {
    let blobId = blobs.current.get(folder);
    if (!blobId) {
      try {
        const { blob, skippedDirs } = await window.electronAPI.team.uploadFolder(spaceId, folder);
        notifySkippedDirs(skippedDirs, t);
        blobId = (blob as { id: string }).id;
      } catch (e) {
        throw decodeTeamError(e);
      }
      blobs.current.set(folder, blobId);
    }
    return teamApi.post<ImportResult>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/skills/import`,
      { blob_id: blobId, on_conflict: onConflict });
  };

  return (
    <>
      {items === null && !listError && <p className="mt-3 text-13 text-muted-foreground">{t('create.machine.scanning')}</p>}
      <BatchCopy items={items} listError={listError} empty={t('create.machine.empty')} submitLabel={t('create.machine.submit')}
        importOne={importOne} onDone={onDone} onCancel={onCancel} />
    </>
  );
}

/** 从自己 Solo 的个人 HOME（Server 上的 ~/.claude、~/.codex、~/.agents/skills）复制，不用选人。 */
function SoloForm({ spaceId, onDone, onCancel }: FormProps) {
  const { t } = useTranslation('teamSkills');
  const [local, setLocal] = useState<LocalSkill[] | null>(null);
  const [listError, setListError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    teamApi
      .get<LocalSkill[]>('/team/v1/me/local-skills')
      .then((list) => live && setLocal(Array.isArray(list) ? list : []))
      .catch((e) => live && setListError(e));
    return () => {
      live = false;
    };
  }, []);

  const items = useMemo(() => local?.map((s) => ({
    key: s.path,
    name: s.name,
    sub: `${s.description || s.path} · ${t(`provider.${s.provider}`, { defaultValue: s.provider })}`,
  })) ?? null, [local, t]);

  return (
    <>
      {local === null && !listError && <p className="mt-3 text-13 text-muted-foreground">{t('create.solo.scanning')}</p>}
      <BatchCopy items={items} listError={listError ? skillErrorText(t, listError) : ''} empty={t('create.solo.empty')}
        submitLabel={t('create.solo.submit')} onDone={onDone} onCancel={onCancel}
        importOne={(path, onConflict) => teamApi.post<ImportResult>(
          `/team/v1/spaces/${encodeURIComponent(spaceId)}/skills/import-local`,
          { mine: true, path, on_conflict: onConflict })} />
    </>
  );
}

function EmployeeForm({ spaceId, onDone, onCancel }: FormProps) {
  const { t } = useTranslation('teamSkills');
  const { myId } = useSpace(spaceId);
  const employees = (useQuery(employeeListOptions(spaceId), teamQueryClient).data ?? []).filter((e) => !e.archived_at) as EmployeeLite[];
  const [employeeId, setEmployeeId] = useState('');
  const [local, setLocal] = useState<LocalSkill[] | null>(null);
  const [listError, setListError] = useState<unknown>(null);

  useEffect(() => {
    setLocal(null);
    setListError(null);
    if (!employeeId) return;
    let live = true;
    teamApi
      .get<LocalSkill[]>(`/team/v1/employees/${encodeURIComponent(employeeId)}/local-skills`)
      .then((list) => live && setLocal(Array.isArray(list) ? list : []))
      .catch((e) => live && setListError(e));
    return () => {
      live = false;
    };
  }, [employeeId]);

  const items = useMemo(() => local?.map((s) => ({
    key: s.path,
    name: s.name,
    sub: `${s.description || s.path} · ${t(`provider.${s.provider}`, { defaultValue: s.provider })}`,
  })) ?? null, [local, t]);

  // 照 Multica：从工位复制只给数字员工的所有者
  const mine = employees.filter((e) => e.owner_id === myId);
  return (
    <>
      <FormField label={t('create.employee.employee')}>
        {(control) => (
          <div className="mt-1">
            <ActorField
              id={control.id}
              ariaLabel={t('create.employee.employee')}
              placeholder={t('create.employee.pick')}
              value={employeeId}
              onChange={setEmployeeId}
              options={mine.map((e) => actorOption('employee', e.id, e.name, e.id))}
            />
          </div>
        )}
      </FormField>
      {mine.length === 0 && <p className="mt-2 text-12 text-muted-foreground">{t('create.employee.noneOwned')}</p>}
      <BatchCopy key={employeeId} items={items} listError={listError ? skillErrorText(t, listError) : ''} empty={t('create.employee.empty')}
        submitLabel={t('create.employee.submit')} onDone={onDone} onCancel={onCancel}
        importOne={(path, onConflict) => teamApi.post<ImportResult>(
          `/team/v1/spaces/${encodeURIComponent(spaceId)}/skills/import-local`,
          { employee_id: employeeId, path, on_conflict: onConflict })} />
    </>
  );
}
