/**
 * 把一个团队模板装进团队空间：（没指定模板时先从库里挑）→ 预览模板里的每一项，逐项选「新建 / 用本空间已有的 / 不装」
 * （撞名的 Skill 默认接上同名的那个；改成不装时离不开它的项一起不装，改回来时它离不开的项一起装回来）→ 新建的项撞名
 * 可改名，数字员工默认用「运行」一节的引擎和模型、可以单独设置，环境变量当场填 → 安装 → 结果页列出新建的东西、点了跳过去。
 * 设置·团队模板、数字员工页、自动化页的「从模板安装」都打开它；新建团队空间页直接调同一个安装接口。
 */
import { ArrowRight, CircleCheck, Info } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { ActorFace } from '../avatar/ActorAvatar';
import { ActorField, actorOption } from '../components/ActorField';
import { LoadFailed } from '../components/LoadStates';
import { EngineModelFields, FormSection } from '../employees/EmployeeForm';
import { Modal } from '../workflows/parts';
import {
  applyChoice,
  defaultChoices,
  isUsable,
  installedItemPath,
  nameProblems,
  normalizeCreated,
  normalizeFullPreview,
  templateEngine,
  templatesApi,
  INSTALL_KINDS,
  TEMPLATE_NAME_LIMITS,
  useTemplates,
  type Choice,
  type CreatedItem,
  type ExistingOption,
  type Preview,
  type PreviewItem,
  type RenameProblem,
  type Runtime,
  type TeamTemplate,
  type TemplateBinding,
} from './model';
import { TemplateCard } from './TemplateCard';

type Step = 'pick' | 'preview' | 'result';

const NEW_RUNTIME: Runtime = { engine: 'claude', model: '', effort: '' };

/** 模板里员工最多的那个引擎（一样多取先出现的）当「运行」一节的默认 */
function commonEngine(items: PreviewItem[]): Runtime['engine'] {
  const counts = new Map<string, number>();
  for (const i of items) if (i.kind === 'employee') counts.set(templateEngine(i.engine), (counts.get(templateEngine(i.engine)) ?? 0) + 1);
  let best: Runtime['engine'] = 'claude';
  let n = 0;
  for (const [engine, c] of counts) if (c > n) [best, n] = [engine as Runtime['engine'], c];
  return best;
}

export function InstallDialog({
  spaceId,
  template,
  open,
  onOpenChange,
  initialChoices,
  onInstalled,
}: {
  spaceId: string;
  /** 不给就先从模板库里挑 */
  template: TeamTemplate | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialChoices?: Record<string, Choice>;
  onInstalled?: () => void;
}) {
  const { t } = useTranslation('teamTemplates');
  const navigate = useNavigate();
  const [picked, setPicked] = useState<TeamTemplate | null>(template);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  /** 单独设置运行的员工 key；其余新建的员工用 `shared` */
  const [custom, setCustom] = useState<Set<string>>(new Set());
  const [shared, setShared] = useState<Runtime>(NEW_RUNTIME);
  const [created, setCreated] = useState<CreatedItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const tpl = picked ?? template;
  const step: Step = created.length ? 'result' : tpl ? 'preview' : 'pick';
  const items = preview?.items ?? null;

  const fail = (e: unknown) => {
    const err = decodeTeamError(e);
    setError(t(`errors.${err.code}`, { defaultValue: err.code !== 'unknown' ? err.message : t('errors.generic') }));
  };

  // 选定模板后取预览（换空间、换模板重取），按预览给每项默认处理
  useEffect(() => {
    if (!open || !tpl) return;
    let alive = true;
    setPreview(null);
    setChoices({});
    setError('');
    templatesApi
      .preview(tpl.id, spaceId)
      .then((res) => {
        if (!alive) return;
        const pv = normalizeFullPreview(res);
        const engine = commonEngine(pv.items);
        setPreview(pv);
        const defaults = defaultChoices(pv.items);
        for (const [key, current] of Object.entries(initialChoices ?? {})) {
          const initial = defaults[key];
          if (current.action === 'skip') defaults[key] = current;
          else if (initial?.action === 'create' && current.action === 'create' && current.runtime) {
            defaults[key] = { ...initial, runtime: current.runtime };
          }
        }
        setChoices(defaults);
        const provided = Object.values(initialChoices ?? {}).find((c) => c.action === 'create' && c.runtime);
        setShared(provided?.action === 'create' && provided.runtime ? provided.runtime : { ...NEW_RUNTIME, engine });
        setCustom(new Set(pv.items.filter((i) => i.kind === 'employee' && templateEngine(i.engine) !== engine).map((i) => i.key)));
      })
      .catch((e) => {
        if (!alive) return;
        setPreview({ version: 1, items: [], existing: {} });
        fail(e);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tpl?.id, spaceId]);

  const close = () => {
    setPicked(null);
    setPreview(null);
    setChoices({});
    setCustom(new Set());
    setShared(NEW_RUNTIME);
    setCreated([]);
    setError('');
    onOpenChange(false);
  };

  const needs = useMemo(() => Object.fromEntries((items ?? []).map((i) => [i.key, i.needs])), [items]);
  const byKey = useMemo(() => new Map((items ?? []).map((i) => [i.key, i])), [items]);
  const fresh = useMemo(() => (items ? defaultChoices(items) : {}), [items]);
  const revive = (key: string): Choice => fresh[key];
  const choose = (key: string, next: Choice) => setChoices((c) => applyChoice(c, needs, key, next, revive));
  const patchCreate = (key: string, patch: Partial<Extract<Choice, { action: 'create' }>>) =>
    setChoices((c) => {
      const cur = c[key];
      return cur?.action === 'create' ? { ...c, [key]: { ...cur, ...patch } } : c;
    });

  const problems = items ? nameProblems(items, choices) : {};
  const hasProblems = Object.keys(problems).length > 0;
  const creating = (items ?? []).filter((i) => choices[i.key]?.action === 'create');
  const bindingsReady = creating.every((item) => {
    const c = choices[item.key];
    return c?.action === 'create' && (item.bindings ?? []).every((b) =>
      b.required ? !!c.bindings?.[b.key] : c.bindings?.[b.key] !== undefined);
  });
  const sharedUsed = creating.some((i) => i.kind === 'employee' && !custom.has(i.key));
  const modelsReady =
    (!sharedUsed || !!shared.model) &&
    creating.every((i) => i.kind !== 'employee' || !custom.has(i.key) || !!(choices[i.key] as { runtime?: Runtime }).runtime?.model);

  const install = async () => {
    if (!tpl || !items) return;
    setBusy(true);
    setError('');
    // 没单独设置的员工用「运行」一节的那套
    const final: Record<string, Choice> = {};
    for (const [key, c] of Object.entries(choices))
      final[key] = c.action === 'create' && c.runtime && !custom.has(key) ? { ...c, runtime: shared } : c;
    const names = Object.fromEntries(Object.entries(final).flatMap(([k, c]) => (c.action === 'create' ? [[k, c.name.trim()]] : [])));
    try {
      const res = await templatesApi.install(tpl.id, spaceId, final);
      if (onInstalled) { onInstalled(); return; }
      const list = normalizeCreated(res?.created, items, names);
      // 服务端没回 created 也算装好：结果页至少列出新建的那些（没法跳）
      setCreated(list.length ? list : creating.map((i) => ({ kind: i.kind, id: '', name: names[i.key] ?? i.name })));
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const open_ = (item: CreatedItem) => {
    close();
    navigate(installedItemPath(spaceId, item));
  };

  const title =
    step === 'result' ? t('install.doneTitle') : tpl ? t('install.title', { name: tpl.name }) : t('install.pickTitle');

  return (
    <Modal open={open} onOpenChange={(next) => !next && !busy && close()} title={title} width={680}>
      {step === 'pick' && <PickStep onPick={setPicked} />}

      {step === 'preview' && (
        <>
          {items === null ? (
            <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>
          ) : (
            <section aria-label={t('install.previewTitle')} className="flex flex-col gap-2">
              <h3 className="text-13 font-medium text-[var(--text-primary)]">{t('install.previewTitle')}</h3>
              <ul className="flex flex-col divide-y divide-[var(--settings-theme-card-border)] rounded-lg border border-[var(--settings-theme-card-border)]">
                {INSTALL_KINDS.flatMap((kind) => items.filter((i) => i.kind === kind)).map((item) => (
                  <ChoiceRow
                    key={item.key}
                    item={item}
                    choice={choices[item.key] ?? { action: 'skip' }}
                    existing={isUsable(item.kind) ? preview!.existing[item.kind] ?? [] : []}
                    targets={preview!.existing}
                    needed={item.needs.map((k) => byKey.get(k)?.name ?? k)}
                    skippedNeeds={item.needs.filter((k) => choices[k]?.action === 'skip').map((k) => byKey.get(k)?.name ?? k)}
                    problem={problems[item.key]}
                    custom={custom.has(item.key)}
                    disabled={busy}
                    onChoose={(next) => choose(item.key, next)}
                    onPatch={(patch) => patchCreate(item.key, patch)}
                    onCustom={(on) =>
                      setCustom((s) => {
                        const next = new Set(s);
                        if (on) next.add(item.key);
                        else next.delete(item.key);
                        return next;
                      })
                    }
                  />
                ))}
              </ul>
            </section>
          )}
          {sharedUsed && (
            <FormSection title={t('install.runtimeTitle')}>
              <EngineModelFields
                engine={shared.engine}
                model={shared.model}
                effort={shared.effort}
                disabled={busy}
                onChange={(p) => setShared((v) => ({ ...v, ...p }))}
              />
            </FormSection>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {error && <span role="alert" className="mr-auto text-13 text-[var(--error-fg)]">{error}</span>}
            {!error && hasProblems && <span className="mr-auto text-12 text-[var(--error-fg)]">{t('install.fixNames')}</span>}
            {!error && !hasProblems && items && items.length > 0 && creating.length === 0 && (
              <span className="mr-auto text-12 text-[var(--text-secondary)]">{t('install.nothing')}</span>
            )}
            {!template && (
              <Button variant="secondary" onClick={() => setPicked(null)} disabled={busy}>
                {t('install.back')}
              </Button>
            )}
            <Button variant="secondary" onClick={close} disabled={busy}>
              {t('cancel')}
            </Button>
            <Button
              variant="cta"
              onClick={() => void install()}
              disabled={!creating.length || hasProblems || !modelsReady || !bindingsReady || busy}
              loading={busy}
            >
              {creating.length ? t('install.submitCount', { count: creating.length }) : t('install.submit')}
            </Button>
          </div>
        </>
      )}

      {step === 'result' && (
        <>
          <p className="flex items-center gap-1.5 text-13 text-[var(--text-primary)]">
            <CircleCheck size={15} aria-hidden className="text-[var(--text-secondary)]" />
            {t('install.doneHint', { count: created.length })}
          </p>
          <ul className="flex flex-col divide-y divide-[var(--settings-theme-card-border)] rounded-lg border border-[var(--settings-theme-card-border)]">
            {created.map((item, i) => (
              <li key={`${item.kind}:${item.id || i}`} className="flex items-center gap-3 px-3 py-2 text-13">
                <span className="w-20 shrink-0 text-12 text-[var(--text-tertiary)]">{t(`kinds.${item.kind}`)}</span>
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                {item.id && (
                  <Button size="sm" variant="secondary" tone="quiet" aria-label={t('install.openItem', { name: item.name })} onClick={() => open_(item)}>
                    {t('install.open')}
                    <ArrowRight size={13} aria-hidden />
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {(created.some((c) => c.kind === 'autopilot') || created.some((c) => c.kind === 'employee')) && (
            <div className="flex flex-col gap-1 rounded-lg bg-[var(--warning-bg-soft)] px-3.5 py-3 text-13 text-[var(--text-primary)]">
              {created.some((c) => c.kind === 'autopilot') && (
                <p className="flex gap-1.5"><Info size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />{t('install.autopilotsPaused')}</p>
              )}
              {created.some((c) => c.kind === 'employee') && (
                <p className="flex gap-1.5"><Info size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />{t('install.undoHint')}</p>
              )}
            </div>
          )}
          <div className="flex justify-end">
            <Button variant="cta" onClick={close}>
              {t('install.finish')}
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** 一项的处理：下拉选新建 / 不装 / 用已有的；新建时撞名或改过名给名字框，员工给环境变量和单独的运行设置 */
function ChoiceRow({
  item,
  choice,
  existing,
  skippedNeeds,
  needed,
  targets,
  problem,
  custom,
  disabled,
  onChoose,
  onPatch,
  onCustom,
}: {
  item: PreviewItem;
  choice: Choice;
  existing: { id: string; name: string }[];
  /** 它离不开、但被设成不装的项（它因此也不装） */
  skippedNeeds: string[];
  needed: string[];
  targets: Record<string, ExistingOption[]>;
  problem?: RenameProblem;
  custom: boolean;
  disabled: boolean;
  onChoose: (next: Choice) => void;
  onPatch: (patch: Partial<Extract<Choice, { action: 'create' }>>) => void;
  onCustom: (on: boolean) => void;
}) {
  const { t } = useTranslation('teamTemplates');
  const value = choice.action === 'use' ? `use:${choice.id}` : choice.action;
  const options = [
    { value: 'create', label: t('install.action.create') },
    { value: 'skip', label: t('install.action.skip') },
    ...existing.map((o) => ({
      value: `use:${o.id}`,
      label: t('install.action.use', { name: o.name }),
      group: t('install.action.useGroup'),
      icon: item.kind === 'employee' || item.kind === 'squad' ? <ActorFace type={item.kind} id={o.id} name={o.name} /> : undefined,
    })),
  ];
  const pick = (v: string) =>
    onChoose(
      v === 'skip'
        ? { action: 'skip' }
        : v.startsWith('use:')
          ? { action: 'use', id: v.slice(4) }
          : item.kind === 'employee'
            ? { action: 'create', name: item.new_name, runtime: { engine: templateEngine(item.engine), model: '', effort: '' }, env: {} }
            : { action: 'create', name: item.new_name },
    );
  const create = choice.action === 'create' ? choice : null;
  const showName = !!create && (item.conflict || create.name !== item.name);
  const envKeys = item.env_keys ?? [];
  return (
    <li data-testid="template-preview-row" data-key={item.key} className="flex flex-col gap-2 px-3 py-2 text-13">
      <div className="flex items-center gap-3">
        <span className="w-20 shrink-0 text-12 text-[var(--text-tertiary)]">{t(`kinds.${item.kind}`)}</span>
        <span className={cn('min-w-0 flex-1 truncate', choice.action === 'skip' && 'text-[var(--text-tertiary)] line-through')}>{item.name}</span>
        {item.conflict && choice.action === 'create' && <span className="shrink-0 text-12 text-[var(--warning-fg)]">{t('install.conflict')}</span>}
        <SelectField
          size="sm"
          className="w-44 shrink-0"
          value={value}
          options={options}
          disabled={disabled}
          ariaLabel={t('install.actionLabel', { name: item.name })}
          onValueChange={pick}
        />
      </div>
      {create && needed.length > 0 && (
        <p className="text-12 text-[var(--text-tertiary)]">{t('install.needs', { names: needed.join('、') })}</p>
      )}
      {create && item.bindings?.map((slot) => (
        <BindingField key={slot.key} slot={slot} name={item.kind === 'autopilot' && slot.kind === 'project' ? item.name : slot.name}
          value={create.bindings?.[slot.key]} options={targets[slot.kind] ?? []} disabled={disabled}
          onChange={(id) => onPatch({ bindings: { ...create.bindings, [slot.key]: id } })}
        />
      ))}
      {choice.action === 'skip' && skippedNeeds.length > 0 && (
        <p className="pl-[92px] text-12 text-[var(--text-tertiary)]">{t('install.skippedBecause', { names: skippedNeeds.join('、') })}</p>
      )}
      {create && (showName || item.kind === 'employee') && (
        <div className="flex flex-col gap-2 pl-[92px]">
          {showName && (
            <div className="flex flex-col gap-1">
              <Input
                aria-label={t('install.renameLabel', { name: item.name })}
                value={create.name}
                maxLength={TEMPLATE_NAME_LIMITS[item.kind] ?? 128}
                disabled={disabled}
                onChange={(name) => onPatch({ name })}
              />
              {problem && <span className="text-12 text-[var(--error-fg)]">{t(`install.problem.${problem}`)}</span>}
            </div>
          )}
          {envKeys.map((key) => (
            <label key={key} className="flex items-center gap-2 text-12 text-[var(--text-secondary)]">
              <code className="w-40 shrink-0 truncate font-mono">{key}</code>
              <Input
                aria-label={t('install.envLabel', { name: item.name, key })}
                value={create.env?.[key] ?? ''}
                placeholder={t('install.envPlaceholder')}
                disabled={disabled}
                onChange={(v) => onPatch({ env: { ...create.env, [key]: v } })}
              />
            </label>
          ))}
          {item.kind === 'employee' && (
            <label className="flex items-center gap-2 text-12 text-[var(--text-secondary)]">
              <input type="checkbox" checked={custom} disabled={disabled} onChange={(e) => onCustom(e.target.checked)} />
              {t('install.customRuntime')}
            </label>
          )}
          {item.kind === 'employee' && custom && create.runtime && (
            <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)] overflow-hidden')}>
              <EngineModelFields
                engine={create.runtime.engine}
                model={create.runtime.model}
                effort={create.runtime.effort}
                disabled={disabled}
                onChange={(p) => onPatch({ runtime: { ...create.runtime!, ...p } })}
              />
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function BindingField({ slot, name, value, options, disabled, onChange }: {
  slot: TemplateBinding;
  name: string;
  value: string | null | undefined;
  options: ExistingOption[];
  disabled: boolean;
  onChange: (value: string | null) => void;
}) {
  const { t } = useTranslation('teamTemplates');
  const label = t(`install.binding.${slot.kind.startsWith('property_') ? 'property' : slot.kind}`, { name });
  const choices = [
    ...(!slot.required ? [{ value: '__none', label: t(slot.workflow_key ? 'install.workflowStatus' : 'install.leaveEmpty') }] : []),
    ...options.map((o) => slot.kind === 'member' ? actorOption('member', o.id, o.name, o.id) : { value: o.id, label: o.name }),
  ];
  const props = { ariaLabel: label, placeholder: t('install.selectBinding'), disabled, options: choices,
    value: value === null ? '__none' : value ?? '' };
  const select = (id: string) => onChange(id === '__none' ? null : id);
  return (
    <div className="flex flex-col gap-1 pl-3 text-12 text-[var(--text-secondary)]">
      <span>{label}</span>
      {slot.kind === 'member' ? <ActorField {...props} onChange={select} /> :
        <SelectField {...props} size="sm" onValueChange={select} />}
      {slot.required && !options.length && <span className="text-[var(--warning-fg)]">{t('install.noTargets')}</span>}
    </div>
  );
}

function PickStep({ onPick }: { onPick: (tpl: TeamTemplate) => void }) {
  const { t } = useTranslation('teamTemplates');
  const { templates, loading, loadError, refresh } = useTemplates();
  if (loadError) return <LoadFailed onRetry={refresh} />;
  if (loading) return <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>;
  if (!templates.length) return <p className="text-13 text-[var(--text-secondary)]">{t('library.empty')}</p>;
  return (
    <div className="flex flex-col gap-2">
      {templates.map((tpl) => (
        <TemplateCard
          key={tpl.id}
          template={tpl}
          actions={
            <Button size="sm" variant="secondary" onClick={() => onPick(tpl)}>
              {t('install.pick')}
            </Button>
          }
        />
      ))}
    </div>
  );
}
