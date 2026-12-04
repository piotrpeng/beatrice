/**
 * 把本团队空间调好的东西发布成团队模板（只有 owner / admin 打开得到）：填名称、描述，按类勾数字员工、Skills、小队、
 * 工作流、快捷操作、任务标签、Skill 标签、共享视图、自动化。提示并可一键补勾依赖；
 * 底部写明哪些东西不会进模板。
 */
import { useQueries } from '@tanstack/react-query';
import { ShieldOff, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import { SelectBox } from '../components/ListToolbar';
import { ActorFace } from '../avatar/ActorAvatar';
import { LoadFailed } from '../components/LoadStates';
import { squadMembersOptions } from '../query/pageQueries';
import { teamQueryClient } from '../query/client';
import { Modal } from '../workflows/parts';
import {
  addMissing,
  emptySelection,
  kindField,
  missingDeps,
  normalizeKind,
  templatesApi,
  TEMPLATE_KINDS,
  useTemplateDetail,
  type Dependency,
  type Selection,
  type TeamTemplate,
  type PublishKind,
} from './model';

type Row = Record<string, unknown>;
interface Option {
  id: string;
  name: string;
}

const LIST_PATH: Record<PublishKind, string> = {
  employee: 'employees',
  skill: 'skills',
  squad: 'squads',
  workflow: 'workflows',
  quick_action: 'quick-actions',
  label: 'labels',
  skill_label: 'labels?resource_type=skill',
  view: 'issue-views',
  autopilot: 'autopilots',
};

/** `template_incomplete` 的 `data.missing`（缺哪个、被谁引用）转成 addMissing 吃的依赖；认不出的类跳过 */
function incompleteDeps(data: unknown): Dependency[] {
  const list = (data as { missing?: unknown } | null)?.missing;
  if (!Array.isArray(list)) return [];
  return list.flatMap((m: Row) => {
    const by = (m?.required_by ?? {}) as Row;
    const kind = normalizeKind(m?.kind);
    const byKind = normalizeKind(by.kind);
    if (!kind || kind === 'project' || kind === 'goal' || !byKind || byKind === 'project' || byKind === 'goal' || !text(m.id)) return [];
    return [{ kind: byKind, id: text(by.id), name: text(by.name), needs: [{ kind, id: text(m.id), name: text(m.name) || text(m.id) }] }];
  });
}

const text = (v: unknown) => (typeof v === 'string' ? v : '');
const nameOf = (r: Row) => text(r.name) || text(r.title) || text(r.id);

/** 取本空间可发布的内容，并算出依赖；任何一类取不到整体算失败（`failed`），由调用方显示重试 */
function useSpaceCatalog(spaceId: string, open: boolean, selection: Selection) {
  const [lists, setLists] = useState<Record<PublishKind, Row[]> | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLists(null);
    setFailed(false);
    const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
    void Promise.all(
      TEMPLATE_KINDS.map(async (kind) => {
        const result = await teamApi.get<Row[] | { workflows: Row[] }>(`${base}/${LIST_PATH[kind]}`);
        const rows = Array.isArray(result) ? result : result?.workflows ?? [];
        return rows.filter((r) => r && !r.archived_at && (
          kind === 'workflow' ? !r.is_default :
          kind === 'quick_action' ? r.visibility === 'public' && r.status !== 'archived' :
          kind === 'view' ? r.shared === true && (r.config as { scope?: string } | undefined)?.scope !== 'my' : true
        ));
      }),
    ).then(
      (all) => {
        if (alive) setLists(Object.fromEntries(TEMPLATE_KINDS.map((k, i) => [k, all[i]])) as Record<PublishKind, Row[]>);
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [spaceId, open, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const catalog = useMemo(() => {
    const options = Object.fromEntries(
      TEMPLATE_KINDS.map((k) => [k, (lists?.[k] ?? []).map((r) => ({ id: text(r.id), name: nameOf(r) }))]),
    ) as Record<PublishKind, Option[]>;
    const employeeName = new Map(options.employee.map((o) => [o.id, o.name]));
    const squadName = new Map(options.squad.map((o) => [o.id, o.name]));
    const deps: Dependency[] = [];
    const add = (kind: PublishKind, r: Row, needs: Dependency['needs']) => {
      const real = needs.filter((n) => n.id);
      if (real.length) deps.push({ kind, id: text(r.id), name: nameOf(r), needs: real });
    };
    const employee = (id: string) => (employeeName.has(id) ? [{ kind: 'employee' as const, id, name: employeeName.get(id)! }] : []);
    for (const r of lists?.skill ?? []) {
      const labels = Array.isArray(r.labels) ? r.labels as Row[] : [];
      add('skill', r, labels.map((l) => ({ kind: 'skill_label', id: text(l.id), name: nameOf(l) })));
    }
    for (const r of lists?.employee ?? []) {
      const skills = Array.isArray(r.skills) ? (r.skills as Row[]) : [];
      add('employee', r, skills.filter((s) => s.enabled !== false).map((s) => ({ kind: 'skill' as const, id: text(s.id), name: nameOf(s) })));
    }
    const actor = (type: unknown, id: string): Dependency['needs'] => {
      if (type === 'employee') return employee(id);
      return type === 'squad' && squadName.has(id) ? [{ kind: 'squad', id, name: squadName.get(id)! }] : [];
    };
    for (const r of lists?.autopilot ?? []) add('autopilot', r, actor(r.assignee_type, text(r.assignee_id)));
    for (const r of lists?.quick_action ?? []) add('quick_action', r, actor(r.target_type, text(r.target_id)));
    for (const r of lists?.workflow ?? []) {
      const steps = (r.steps ?? []) as { handler: { type: string; id?: string } }[];
      add('workflow', r, steps.flatMap(({ handler }) => actor(handler.type, text(handler.id))));
    }
    for (const r of lists?.view ?? []) {
      const filters = (r.config as { filters?: { label?: string[]; assignee?: string[]; creator?: string[] } } | undefined)?.filters;
      const labels = options.label.filter(({ id }) => filters?.label?.includes(id));
      const actors = [...new Set([...(filters?.assignee ?? []), ...(filters?.creator ?? [])])];
      add('view', r, [
        ...labels.map((label) => ({ kind: 'label' as const, ...label })),
        ...actors.flatMap((value) => {
          const [type, id] = value.split(':');
          return actor(type, id);
        }),
      ]);
    }
    return { options, deps };
  }, [lists]);

  // 直接选中的小队、随工作流等依赖将要勾入的小队，预览不足时才补取完整成员。
  const expandedSquads = useMemo(() => {
    const required = new Set(selection.squad);
    for (const dep of catalog.deps) {
      if (selection[dep.kind].includes(dep.id)) {
        for (const need of dep.needs) if (need.kind === 'squad') required.add(need.id);
      }
    }
    return (lists?.squad ?? []).filter((r) => open && required.has(text(r.id))
      && Number(r.member_count) > (Array.isArray(r.member_preview) ? r.member_preview.length : 0));
  }, [catalog, lists, open, selection]);
  const memberQueries = useQueries({
    queries: expandedSquads.map((r) => squadMembersOptions(spaceId, text(r.id))),
    combine: (results) => ({ members: results.map((q) => q.data), loading: results.some((q) => q.isFetching) }),
  }, teamQueryClient);
  const deps = useMemo(() => {
    const fullMembers = new Map(expandedSquads.map((r, i) => [text(r.id), memberQueries.members[i]]));
    const roster = (lists?.squad ?? []).map((r): Dependency => {
      const members = fullMembers.get(text(r.id)) ?? (Array.isArray(r.member_preview) ? r.member_preview as Row[] : []);
      const ids = new Set([text(r.leader_id)]);
      for (const m of members) {
        if (m.member_type === 'employee') ids.add(text(m.member_id));
      }
      const employees = catalog.options.employee.filter((e) => ids.has(e.id));
      return { kind: 'squad', id: text(r.id), name: nameOf(r), needs: employees.map((e) => ({ ...e, kind: 'employee' })) };
    });
    return [...catalog.deps, ...roster];
  }, [catalog, lists, expandedSquads, memberQueries]);
  return { loading: !lists && !failed, failed, retry, options: catalog.options, deps, loadingMembers: memberQueries.loading };
}

export function PublishDialog({
  spaceId,
  open,
  onOpenChange,
  onPublished,
  template,
}: {
  spaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPublished?: () => void;
  /** 给了就是给这个模板发布新版本：名称、描述预填，发布时选过的（还在本空间的）预先勾上 */
  template?: TeamTemplate | null;
}) {
  const { t } = useTranslation('teamTemplates');
  const [selection, setSelection] = useState<Selection>(emptySelection);
  const { loading, failed, retry, options, deps, loadingMembers } = useSpaceCatalog(spaceId, open, selection);
  const { template: detail } = useTemplateDetail(open && template ? template.id : '');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // 新版本：等模板详情和本空间目录都到了再预填，只勾还在本空间的
  useEffect(() => {
    if (!open || !template || !detail || detail.id !== template.id || loading) return;
    setName(detail.name);
    setDescription(detail.description ?? '');
    const next = emptySelection();
    for (const kind of TEMPLATE_KINDS) {
      const alive = new Set(options[kind].map((o) => o.id));
      next[kind] = (detail.source_ids?.[kindField(kind)] ?? []).filter((id) => alive.has(id));
    }
    setSelection(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, template?.id, detail, loading]);

  const close = (next: boolean) => {
    if (!next) {
      setName('');
      setDescription('');
      setSelection(emptySelection());
      setError('');
    }
    onOpenChange(next);
  };

  const missing = missingDeps(deps, selection);
  const picked = TEMPLATE_KINDS.reduce((n, k) => n + selection[k].length, 0);
  const total = TEMPLATE_KINDS.reduce((n, kind) => n + options[kind].length, 0);
  const selectGroups = (kinds: readonly PublishKind[], select: boolean) => {
    setSelection((current) => {
      const next = { ...current };
      for (const kind of kinds) next[kind] = select ? options[kind].map((item) => item.id) : [];
      return next;
    });
  };
  const blockedReason = !name.trim() ? t('publish.needName') : picked === 0 ? t('publish.needItems') : '';

  const toggle = (kind: PublishKind, id: string) =>
    setSelection((s) => ({ ...s, [kind]: s[kind].includes(id) ? s[kind].filter((x) => x !== id) : [...s[kind], id] }));

  const publish = async () => {
    setBusy(true);
    setError('');
    try {
      const body: Record<string, unknown> = { name: name.trim(), description: description.trim() };
      for (const kind of TEMPLATE_KINDS) body[kindField(kind)] = selection[kind];
      if (template) {
        const next = await templatesApi.publishVersion(template.id, body);
        toast.success(t('publish.versionDone', { name: name.trim(), version: next?.version ?? '' }));
      } else {
        await templatesApi.publish(spaceId, body);
        toast.success(t('publish.done', { name: name.trim() }));
      }
      onPublished?.();
      close(false);
    } catch (e) {
      const err = decodeTeamError(e);
      const lacks = err.code === 'template_incomplete' ? incompleteDeps(err.data) : [];
      if (lacks.length) {
        // 服务端算出缺的依赖：直接勾上，提示缺了谁，用户确认后再发布一次
        setSelection((s) => addMissing(s, [...deps, ...lacks]));
        setError(t('errors.template_incomplete', { names: lacks.flatMap((d) => d.needs.map((n) => n.name)).join('、') }));
      } else {
        const names = (err.data as { names?: unknown } | undefined)?.names;
        setError(t(`errors.${err.code}`, {
          defaultValue: err.code !== 'unknown' ? err.message : t('errors.generic'),
          names: Array.isArray(names) ? names.join('、') : '',
        }));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={close}
      title={template ? t('publish.versionTitle', { name: template.name }) : t('publish.title')}
      description={template ? t('publish.versionHint') : undefined}
      width={640}
    >
      <FormField label={t('publish.name')}>
        {(control) => <Input {...control} autoFocus value={name} maxLength={128} placeholder={t('publish.namePlaceholder')} onChange={setName} />}
      </FormField>
      <FormField label={t('publish.description')}>
        {(control) => <Textarea {...control} rows={2} value={description} maxLength={2000} placeholder={t('publish.descriptionPlaceholder')} onChange={setDescription} />}
      </FormField>

      {loading ? (
        <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>
      ) : failed ? (
        <LoadFailed onRetry={retry} />
      ) : TEMPLATE_KINDS.every((k) => options[k].length === 0) ? (
        <p className="text-13 text-[var(--text-secondary)]">{t('publish.nothing')}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3 border-b border-[var(--border-default)] pb-2 text-13">
            <label className="flex cursor-pointer items-center gap-2.5 font-medium">
              <SelectBox className="opacity-100" label={t('selectAll')} checked={picked === total}
                indeterminate={picked > 0 && picked < total} onChange={() => selectGroups(TEMPLATE_KINDS, picked !== total)} />
              {t('selectAll')}
            </label>
            <span className="text-12 text-[var(--text-secondary)]">{t('selectionCount', { picked, total })}</span>
          </div>
          {TEMPLATE_KINDS.filter((k) => options[k].length > 0).map((kind) => (
            <fieldset key={kind} className="flex flex-col gap-1">
              <legend className="mb-1 text-13 font-medium text-[var(--text-primary)]">
                <label className="inline-flex cursor-pointer items-center gap-2.5">
                  <SelectBox className="opacity-100" label={t('selectGroup', { group: t(`kinds.${kind}`) })}
                    checked={selection[kind].length === options[kind].length}
                    indeterminate={selection[kind].length > 0 && selection[kind].length < options[kind].length}
                    onChange={() => selectGroups([kind], selection[kind].length !== options[kind].length)} />
                  {t(`kinds.${kind}`)}
                </label>
                <span className="ml-1.5 text-12 font-normal text-[var(--text-tertiary)]">
                  {selection[kind].length}/{options[kind].length}
                </span>
              </legend>
              <div className="flex max-h-40 flex-col overflow-auto rounded-lg border border-[var(--settings-theme-card-border)]">
                {options[kind].map((o) => (
                  <label key={o.id} className="flex cursor-pointer items-center gap-2.5 px-3 py-1.5 text-13 hover:bg-[var(--surface-hover)]">
                    <input type="checkbox" checked={selection[kind].includes(o.id)} onChange={() => toggle(kind, o.id)} />
                    {(kind === 'employee' || kind === 'squad') && <ActorFace type={kind} id={o.id} name={o.name} />}
                    <span className="min-w-0 flex-1 truncate">{o.name}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
      )}

      {missing.length > 0 && (
        <div role="status" data-testid="template-missing-deps" className="flex flex-col gap-1.5 rounded-lg bg-[var(--warning-bg-soft)] px-3.5 py-3 text-13">
          <div className="flex items-center gap-1.5 font-medium text-[var(--warning-fg)]">
            <TriangleAlert size={14} aria-hidden />
            {t('publish.depsTitle')}
          </div>
          <ul className="flex flex-col gap-0.5 text-[var(--text-primary)]">
            {missing.map((d) => (
              <li key={`${d.kind}:${d.id}`}>
                {t(`publish.deps.${d.kind}`, { name: d.name, needs: d.needs.map((n) => n.name).join('、') })}
              </li>
            ))}
          </ul>
          <Button size="sm" variant="secondary" className="self-start" disabled={loadingMembers} onClick={() => setSelection((s) => addMissing(s, deps))}>
            {t('publish.addDeps')}
          </Button>
        </div>
      )}

      <div className="flex gap-2 rounded-lg border border-[var(--settings-theme-card-border)] px-3.5 py-3 text-13 text-[var(--text-secondary)]">
        <ShieldOff size={14} aria-hidden className="mt-0.5 shrink-0" />
        <p>{t('publish.excluded')}</p>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {(error || blockedReason) && (
          <span role={error ? 'alert' : undefined} className={error ? 'mr-auto text-13 text-[var(--error-fg)]' : 'mr-auto text-12 text-[var(--text-secondary)]'}>
            {error || blockedReason}
          </span>
        )}
        <Button variant="secondary" onClick={() => close(false)} disabled={busy}>
          {t('cancel')}
        </Button>
        <Button variant="cta" onClick={() => void publish()} disabled={!!blockedReason || busy || loadingMembers} loading={busy}>
          {template ? t('publish.versionSubmit') : t('publish.submit')}
        </Button>
      </div>
    </Modal>
  );
}
