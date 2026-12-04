/**
 * 数字员工配置的字段组件（新建页、详情「设置」页签共用）。
 * 照 Multica create-agent：分区卡片（身份 / 行为与能力 / 运行 / 谁能用），每行左边名称、右边控件，窄了上下叠。
 * 新建时「行为与能力」里能直接挑团队空间的 skill（照 Multica skill-multi-select），一行一个开关。
 * 名称在空间里重名时（归档的也算）框变红、框下写原因，新建页 / 设置页据此按不了创建 / 保存。
 * 模型直接用 Solo 新建会话的模型选择器（Kwork Server 目录，和 Solo 同一份），思考强度用 Solo 同一套档位名。
 * 没有权限档：数字员工执行一律放行。
 */
import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';

import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_HINT_CLASS, SETTINGS_ROW_LABEL_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { AccessRadioGroup } from '../components/AccessRadioGroup';
import { ActorMultiField, actorOption } from '../components/ActorField';
import { LengthLimit } from '../components/LengthLimit';
import { LoadFailed } from '../components/LoadStates';
import { InstructionsEditor } from '../components/InstructionsEditor';
import { StarterList, useShownStarters } from '../chat/StarterList';
import { teamQueryClient } from '../query/client';
import { skillListOptions } from '../query/pageQueries';
import { filterSkills, type TeamSkill } from '../skills/skills';
import { ACCESS_ICON } from './EmployeeBits';
import { AvatarControl } from '@/components/avatar/AvatarControl';
import {
  concurrencyValid,
  DESCRIPTION_MAX,
  ENGINE_LABEL,
  ENGINES,
  MAX_CONCURRENT,
  MAX_STARTERS,
  MIN_CONCURRENT,
  NAME_MAX,
  type Access,
  type EmployeeDraft,
  type Engine,
  type SpaceMember,
  type Starter,
} from './types';

/** 上传头像的上限：存成 data URL 放在配置里，别太大 */

/** 模型面板（6 行列表 + 搜索）约 340px，再加新建页底栏约 64px */
const MODEL_PANEL_ROOM = 420;

/** 单行、多行输入同一种 8px 圆角和半透明底，压在卡片上不发白 */
export const FIELD_CLASS = 'rounded-lg bg-[color-mix(in_srgb,var(--surface-elevated)_55%,transparent)]';

/** 报错：`text` 是给人看的中文，`raw` 是服务端原文（只放 title，不直接摆给用户） */
export interface EmployeeError {
  text: string;
  raw: string;
}

/** 服务端报错按 code 翻成中文；没有对应的就给一句通用的 */
export function employeeError(t: TFunction, error: unknown): EmployeeError {
  const e = decodeTeamError(error);
  return { text: t(`errors.${e.code}`, { defaultValue: t('errors.generic') }), raw: e.message };
}

export const isNameTaken = (error: unknown) => decodeTeamError(error).code === 'team_employee_name_taken';

/** 分区：卡片外是标题和一句说明，卡片里一行一个字段 */
export function FormSection({ title, hint, hideHeading = false, children }: { title: string; hint?: string; hideHeading?: boolean; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2" aria-label={title}>
      {!hideHeading && <div>
        <h2 className="text-14 font-medium text-[var(--settings-section-title)]">{title}</h2>
        {hint && <p className={SETTINGS_ROW_HINT_CLASS}>{hint}</p>}
      </div>}
      <div className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden divide-y divide-[var(--settings-theme-card-border)]')}>{children}</div>
    </section>
  );
}

/**
 * 卡片里的一行：左边名称 + 说明，右边控件；`stack` 时控件另起一行占满（指令、开场建议这种大块），
 * `toggle` 时控件贴右边缘、上下居中（开关）。
 */
export function Field({
  label,
  hint,
  stack,
  toggle,
  children,
}: {
  label: string;
  hint?: ReactNode;
  stack?: boolean;
  toggle?: boolean;
  children: ReactNode;
}) {
  if (toggle) {
    return (
      <div className="flex items-center justify-between gap-4 px-4 py-3.5">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className={SETTINGS_ROW_LABEL_CLASS}>{label}</span>
          {hint && <span className={SETTINGS_ROW_HINT_CLASS}>{hint}</span>}
        </div>
        <div className="shrink-0">{children}</div>
      </div>
    );
  }
  return (
    <div className={cn('flex flex-col gap-2 px-4 py-3.5', !stack && 'sm:grid sm:grid-cols-[minmax(0,200px)_minmax(0,1fr)] sm:items-start sm:gap-4')}>
      <div className="flex min-w-0 flex-col gap-0.5 sm:pt-1.5">
        <span className={SETTINGS_ROW_LABEL_CLASS}>{label}</span>
        {hint && <span className={SETTINGS_ROW_HINT_CLASS}>{hint}</span>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** 开场建议编辑器，下面照 Multica 预览新对话里实际显示的建议（和对话空状态同一个组件；没配时是内置默认值） */
export function StartersEditor({ value, onChange }: { value: Starter[]; onChange: (v: Starter[]) => void }) {
  const { t } = useTranslation('teamEmployees');
  const preview = useShownStarters(value);
  const set = (i: number, patch: Partial<Starter>) => onChange(value.map((s, j) => (i === j ? { ...s, ...patch } : s)));
  return (
    <div className="flex flex-col gap-2">
      {value.map((starter, i) => (
        <div key={i} className="flex items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Input
              size="sm"
              value={starter.label}
              onChange={(v) => set(i, { label: v })}
              placeholder={t('form.starterLabel')}
              ariaLabel={t('form.starterLabel')}
              maxLength={80}
              inputClassName={FIELD_CLASS}
            />
            <Textarea
              value={starter.prompt}
              onChange={(v) => set(i, { prompt: v })}
              placeholder={t('form.starterPrompt')}
              aria-label={t('form.starterPrompt')}
              maxLength={4000}
              rows={2}
              className={FIELD_CLASS}
            />
          </div>
          <Button
            type="button"
            variant="secondary"
            tone="quiet"
            size="xs"
            aria-label={t('form.starterRemove')}
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          >
            <Trash2 size={13} />
          </Button>
        </div>
      ))}
      {value.length < MAX_STARTERS && (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          compact
          className="self-start"
          onClick={() => onChange([...value, { label: '', prompt: '' }])}
        >
          <Plus size={13} />
          {t('form.starterAdd')}
        </Button>
      )}
      <div className="mt-1 rounded-lg border border-dashed border-[var(--border-default)] px-3 py-2.5" role="group" aria-label={t('form.startersPreview')}>
        <p className="text-12 font-medium text-[var(--text-secondary)]">{t('form.startersPreview')}</p>
        <div className="mt-1.5">
          <StarterList starters={preview.starters} />
        </div>
      </div>
    </div>
  );
}

export function EngineSwitch({
  value,
  disabled,
  onChange,
}: {
  value: Engine;
  disabled?: boolean;
  onChange: (engine: Engine) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <SegmentedControl<Engine>
      aria-label={t('form.engine')}
      value={value}
      disabled={disabled}
      options={ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] }))}
      onValueChange={onChange}
    />
  );
}

/**
 * 引擎 + 模型 + 思考强度。模型目录是 Kwork Server 给当前账号的那份（和 Solo 新建会话同一份，新建、编辑都一样）；
 * 模型、思考强度都是具体值：模型为空时自动取目录第一个，换模型时强度取新模型的推荐档，和 Solo 新建会话一致。
 * 换引擎清掉模型和强度（模型按引擎分桶），由新引擎的目录重新填。
 */
export function EngineModelFields({
  engine,
  model,
  effort,
  disabled,
  onChange,
}: {
  engine: Engine;
  model: string;
  effort: string;
  disabled?: boolean;
  onChange: (patch: { engine?: Engine; model?: string; effort?: string }) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <>
      <Field label={t('form.engine')}>
        <EngineSwitch value={engine} disabled={disabled} onChange={(e) => e !== engine && onChange({ engine: e, model: '', effort: '' })} />
      </Field>
      {/* 按引擎重挂：目录 hook 的状态跟着引擎走，不会拿上一个引擎的目录去填新引擎 */}
      <ModelEffortFields key={engine} engine={engine} model={model} effort={effort} disabled={disabled} onChange={onChange} />
    </>
  );
}

function ModelEffortFields({
  engine,
  model,
  effort,
  disabled,
  onChange,
}: {
  engine: Engine;
  model: string;
  effort: string;
  disabled?: boolean;
  onChange: (patch: { model?: string; effort?: string }) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const { t: tc } = useTranslation();
  const catalog = useAwbRemoteCatalog(undefined, engine === 'codex' ? 'codex' : 'claude-code');
  const models = catalog.capabilities?.availableModels;
  const efforts = useMemo(() => models?.find((m) => m.id === model)?.efforts ?? [], [models, model]);
  const pick = (id: string) => onChange({ model: id, effort: models?.find((m) => m.id === id)?.defaultEffort ?? '' });
  useEffect(() => {
    if (!model && !disabled && !catalog.loading && catalog.startModel) pick(catalog.startModel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, disabled, catalog.loading, catalog.startModel]);
  // 下面放不下面板（还要让出底栏）就往上弹，不盖住「创建」/「保存」；列表限 6 行，多了在里面滚
  const [side, setSide] = useState<'top' | 'bottom'>('bottom');
  const pickSide = (el: HTMLElement) => {
    const { top, bottom } = el.getBoundingClientRect();
    const below = window.innerHeight - bottom;
    setSide(below < MODEL_PANEL_ROOM && top > below ? 'top' : 'bottom');
  };
  const effortOptions = (effort && !efforts.includes(effort) ? [effort] : []).concat(efforts).map((e) => ({
    value: e,
    label: tc(`effortLevels.${e}`, { defaultValue: e }),
  }));
  return (
    <>
      <Field label={t('form.model')} hint={catalog.error ? t('form.modelLoadFailed') : undefined}>
        <div
          className="max-w-[420px]"
          onPointerDownCapture={(e) => pickSide(e.currentTarget)}
          onKeyDownCapture={(e) => pickSide(e.currentTarget)}
        >
          <ModelSelector
            modelId={model}
            effort=""
            vendorKey={engine === 'codex' ? 'codex' : 'cc'}
            providersOverride={catalog.providers}
            triggerVariant="field"
            popoverSide={side}
            maxVisibleModelRows={6}
            configurationEnabled={false}
            disabled={disabled || catalog.loading}
            ariaContext={t('form.model')}
            unknownModelLabel={(id) => id}
            onModelChange={(id) => {
              if (id !== model) pick(id);
            }}
            onEffortChange={() => undefined}
            onProviderChange={(_provider, id) => {
              if (id && id !== model) pick(id);
            }}
          />
        </div>
      </Field>
      {effortOptions.length > 0 && (
        <Field label={t('form.effort')}>
          <SegmentedControl<string>
            aria-label={t('form.effort')}
            value={effort}
            disabled={disabled}
            options={effortOptions}
            onValueChange={(e) => onChange({ effort: e })}
          />
        </Field>
      )}
    </>
  );
}

/**
 * 谁能用三档：标准单选（未选中是描边圆圈，选中是实心圆点），每档一行带图标和说明，直接作为卡片里的行；
 * 指定成员时下面再一行勾人（所有者本来就能用，不列）。
 */
export function AccessPicker({
  access,
  members,
  selected,
  ownerId,
  disabled,
  onChange,
}: {
  access: Access;
  members: SpaceMember[];
  selected: string[];
  ownerId?: string;
  disabled?: boolean;
  onChange: (patch: { access?: Access; access_members?: string[] }) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const candidates = members.filter((m) => m.kind !== 'ai' && m.user_id !== ownerId);
  const toggle = (id: string) =>
    onChange({ access_members: selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id] });
  return (
    <>
      <AccessRadioGroup
        label={t('form.access')}
        options={(['private', 'space', 'members'] as const).map((a) => ({ value: a, label: t(`access.${a}`), icon: ACCESS_ICON[a] }))}
        value={access}
        disabled={disabled}
        onChange={(a) => onChange({ access: a })}
      />
      {access === 'members' && (
        <div className="px-4 py-3">
          {candidates.length === 0 ? (
            <span className="text-12 text-[var(--text-secondary)]">{t('access.noMembers')}</span>
          ) : (
            <ActorMultiField
              ariaLabel={t('access.members')}
              placeholder={t('access.pickMembers')}
              values={selected}
              disabled={disabled}
              onToggle={toggle}
              options={candidates.map((m) => actorOption('member', m.user_id, m.display_name || m.username, m.user_id))}
            />
          )}
        </div>
      )}
    </>
  );
}

export function ConcurrencyInput({
  value,
  disabled,
  onChange,
}: {
  /** NaN 表示输入框是空的或不是整数：表单挡住保存，不替用户夹取 */
  value: number;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const errorId = useId();
  // 输入框里的文字单独存：允许先清空再输新数字；超范围时保留用户输入的原样，让人看见哪里不对
  const [text, setText] = useState(String(value));
  useEffect(() => setText((prev) => (Number.isNaN(value) || Number(prev) === value ? prev : String(value))), [value]);
  const invalid = !concurrencyValid(value);
  return (
    <div className="flex flex-col items-end gap-1">
      <input
        type="number"
        aria-label={t('form.concurrency')}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errorId : undefined}
        min={MIN_CONCURRENT}
        max={MAX_CONCURRENT}
        value={text}
        disabled={disabled}
        onChange={(e) => {
          setText(e.target.value);
          const n = e.target.value.trim() === '' ? Number.NaN : Number(e.target.value);
          onChange(Number.isInteger(n) ? n : Number.NaN);
        }}
        className={cn(
          FIELD_CLASS,
          'h-8 w-24 border px-3 text-13 outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60',
          invalid ? 'border-[var(--error-border)]' : 'border-[var(--border-default)]',
        )}
      />
      {invalid && (
        <p id={errorId} role="alert" className="text-12 text-[var(--error-fg)]">
          {t('form.concurrencyRange', { min: MIN_CONCURRENT, max: MAX_CONCURRENT })}
        </p>
      )}
    </div>
  );
}

/** 身份三项：头像、名称、描述（描述带计数）。`nameTaken` 时名称框变红、框下写原因。 */
export function IdentityFields({
  value,
  disabled,
  nameTaken,
  nameRef,
  pickAvatar,
  onChange,
}: {
  value: Pick<EmployeeDraft, 'avatar' | 'name' | 'description'>;
  disabled?: boolean;
  nameTaken?: boolean;
  nameRef?: Ref<HTMLInputElement>;
  /** 新建时用：不预设头像，没选就显示占位，提交前必须选 */
  pickAvatar?: boolean;
  onChange: (patch: Partial<EmployeeDraft>) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const nameErrorId = useId();
  const nameTooLong = value.name.length > NAME_MAX;
  const descriptionTooLong = value.description.length > DESCRIPTION_MAX;
  return (
    <>
      <Field label={t('form.avatar')}>
        <AvatarControl kind="employee" library value={value.avatar} name={value.name} placeholder={pickAvatar} onChange={(avatar) => onChange({ avatar })} />
      </Field>
      <Field label={t('form.name')}>
        <Input
          size="md"
          value={value.name}
          onChange={(v) => onChange({ name: v })}
          placeholder={t('form.namePlaceholder')}
          ariaLabel={t('form.name')}
          disabled={disabled}
          inputRef={nameRef}
          error={nameTaken || nameTooLong}
          aria-describedby={nameTaken ? nameErrorId : undefined}
          inputClassName={FIELD_CLASS}
        />
        {nameTaken && (
          <p id={nameErrorId} role="alert" className="mt-1.5 text-12 text-[var(--error-fg)]">
            {t('form.nameTaken', { name: value.name.trim() })}
          </p>
        )}
        <LengthLimit value={value.name} max={NAME_MAX} message={t('form.nameTooLong', { max: NAME_MAX })} />
      </Field>
      <Field label={t('form.description')} hint={t('form.descriptionHint')}>
        <Textarea
          value={value.description}
          onChange={(v) => onChange({ description: v })}
          aria-label={t('form.description')}
          placeholder={t('form.descriptionPlaceholder')}
          rows={2}
          disabled={disabled}
          error={descriptionTooLong}
          className={FIELD_CLASS}
        />
        <LengthLimit value={value.description} max={DESCRIPTION_MAX} message={t('form.descriptionTooLong', { max: DESCRIPTION_MAX })} />
      </Field>
    </>
  );
}

/** 运行：引擎、模型、思考强度、并发、记忆。 */
export function RuntimeFields({
  value,
  disabled,
  onChange,
}: {
  value: Pick<EmployeeDraft, 'engine' | 'model' | 'effort' | 'max_concurrent'>;
  disabled?: boolean;
  onChange: (patch: Partial<EmployeeDraft>) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <>
      <EngineModelFields engine={value.engine} model={value.model} effort={value.effort} disabled={disabled} onChange={onChange} />
      <Field label={t('form.concurrency')} hint={t('settings.concurrencyHint')}>
        <ConcurrencyInput value={value.max_concurrent} disabled={disabled} onChange={(max_concurrent) => onChange({ max_concurrent })} />
      </Field>
    </>
  );
}

/** 内置工具开关：记忆、SSH、文档。详情页在「能力 → 工具」，新建表单放在「运行」里 */
export function ToolFields({
  value,
  disabled,
  onChange,
}: {
  value: Pick<EmployeeDraft, 'memory_enabled' | 'ssh_enabled' | 'docs_enabled' | 'host_enabled'>;
  disabled?: boolean;
  onChange: (patch: Partial<EmployeeDraft>) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <>
      <Field label={t('form.memory')} toggle>
        <Switch
          checked={value.memory_enabled}
          disabled={disabled}
          onCheckedChange={(memory_enabled: boolean) => onChange({ memory_enabled })}
          aria-label={t('form.memory')}
        />
      </Field>
      <Field label={t('form.sshTool')} toggle>
        <Switch
          checked={value.ssh_enabled}
          disabled={disabled}
          onCheckedChange={(ssh_enabled: boolean) => onChange({ ssh_enabled })}
          aria-label={t('form.sshTool')}
        />
      </Field>
      <Field label={t('form.docsTool')} toggle>
        <Switch
          checked={value.docs_enabled}
          disabled={disabled}
          onCheckedChange={(docs_enabled: boolean) => onChange({ docs_enabled })}
          aria-label={t('form.docsTool')}
        />
      </Field>
      <Field label={t('form.hostTool')} hint={t('form.hostToolHint')} toggle>
        <Switch
          checked={value.host_enabled}
          disabled={disabled}
          onCheckedChange={(host_enabled: boolean) => onChange({ host_enabled })}
          aria-label={t('form.hostTool')}
        />
      </Field>
    </>
  );
}

/** 新建时挑团队空间的 skill：一行一个，名称说明在左、开关在右，点整行切换；建好后在 Skills 页签还能改 */
export function SkillChecklist({
  spaceId,
  selected,
  onChange,
}: {
  spaceId: string;
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const { data, isPending: loading, isError, refetch } = useQuery(skillListOptions(spaceId), teamQueryClient);
  const [query, setQuery] = useState('');
  const skills = data ?? [];
  // 一次都没取到时不能显示成「还没有 skill」
  if (isError && data === undefined) return <LoadFailed onRetry={() => void refetch()} />;
  if (!loading && skills.length === 0) return <p className="text-13 text-[var(--text-secondary)]">{t('form.skillsEmpty')}</p>;
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  const shown = filterSkills(skills, query);
  return (
    <div className="flex flex-col gap-2">
      <Input size="sm" value={query} onChange={setQuery} placeholder={t('form.skillSearch')} aria-label={t('form.skillSearch')} />
      <div
        role="group"
        aria-label={t('form.skills')}
        className="flex max-h-64 flex-col divide-y divide-[var(--settings-theme-card-border)] overflow-auto rounded-lg border border-[var(--settings-theme-card-border)]"
      >
        {shown.map((s) => (
          <SkillRow key={s.id} skill={s} checked={selected.includes(s.id)} onToggle={() => toggle(s.id)} />
        ))}
        {shown.length === 0 && <p className="px-3 py-4 text-center text-13 text-[var(--text-secondary)]">{t('form.skillNoMatch')}</p>}
      </div>
    </div>
  );
}

function SkillRow({ skill, checked, onToggle }: { skill: TeamSkill; checked: boolean; onToggle: () => void }) {
  const id = useId();
  return (
    <label className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-[var(--surface-hover)]">
      <span id={id} className="min-w-0 flex-1">
        <span className="block truncate text-13 font-medium text-[var(--text-primary)]">{skill.name}</span>
        {skill.description && <span className="block truncate text-12 text-[var(--text-secondary)]">{skill.description}</span>}
      </span>
      <Switch checked={checked} onCheckedChange={onToggle} aria-labelledby={id} />
    </label>
  );
}

/** 新建表单：身份 / 行为与能力 / 运行 / 谁能用四个分区。 */
export function EmployeeForm({
  spaceId,
  value,
  members,
  nameTaken,
  nameRef,
  pickAvatar,
  onChange,
}: {
  spaceId: string;
  value: EmployeeDraft;
  members: SpaceMember[];
  nameTaken?: boolean;
  nameRef?: Ref<HTMLInputElement>;
  pickAvatar?: boolean;
  onChange: (patch: Partial<EmployeeDraft>) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex flex-col gap-6">
      <FormSection title={t('form.sectionIdentity')}>
        <IdentityFields value={value} nameTaken={nameTaken} nameRef={nameRef} pickAvatar={pickAvatar} onChange={onChange} />
      </FormSection>
      <FormSection title={t('form.sectionBehavior')}>
        <Field label={t('form.instructions')} stack>
          <InstructionsEditor value={value.instructions} onChange={(v) => onChange({ instructions: v })}
            label={t('form.instructions')} placeholder={t('form.instructionsPlaceholder')} className="min-h-[240px]" />
        </Field>
        <Field label={t('form.skills')} stack>
          <SkillChecklist spaceId={spaceId} selected={value.skill_ids ?? []} onChange={(skill_ids) => onChange({ skill_ids })} />
        </Field>
        <Field label={t('form.starters')} hint={t('form.startersHint')} stack>
          <StartersEditor value={value.starters} onChange={(starters) => onChange({ starters })} />
        </Field>
      </FormSection>
      <FormSection title={t('form.sectionRuntime')}>
        <RuntimeFields value={value} onChange={onChange} />
        <ToolFields value={value} onChange={onChange} />
      </FormSection>
      <FormSection title={t('form.access')}>
        <AccessPicker access={value.access} members={members} selected={value.access_members} onChange={onChange} />
      </FormSection>
    </div>
  );
}
