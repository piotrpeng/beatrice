/**
 * 新建团队空间（照 Multica 新建工作区：建工作区的同时建好 Mika、进入和它的对话）：所有人在切换器里点「新建团队空间」、
 * 或所在空间没了又从没进过 Team 时，进这个整页，路由 `#/team-onboarding`，不挂 Team 导航。
 *
 * 和应用设置同一套写法（「← 标题」、居中的内容列、标题 + 卡片的分节），只有一列，一页填完，从上到下：
 *   「从哪开始」（一行下拉：空白空间 + 全公司模板库，多于 5 个时下拉里能搜）
 *   → 选了模板时它的身份卡（名称、描述、发布信息）→ 名称（URL、任务前缀按名称生成，收成一行可展开改）
 *   → 团队助手 Amadeus（默认开；下面一套引擎、模型、思考强度，Amadeus 和模板里的员工共用）
 *   → 选了模板时列出模板里的全部内容（和设置·团队模板的详情抽屉同一份 `TemplateDetail`）
 *   → 最下面一句「将创建什么、建好去哪」+「取消 / 创建」
 * - 点一次「创建」：建空间 → 装模板（选了模板时）
 *
 * - 空间建好后后面哪步失败（模板没装上、Amadeus 没启用上），起点和空间字段锁住、底栏写明空间已建好，
 *   可以「重试」只补没做完的，或「进入团队空间」到此为止；空间建好后就不能取消了
 * - 取消 / 左上角返回回到进来前的页面（入口用路由 state 的 `back` 带过来，没带就回 Solo）
 * - 创建完成、进入团队空间、取消都调 completeOnboarding 按人记在服务端（照 Multica onboarded_at）
 */
import { ArrowLeft, ChevronDown, LayoutTemplate, Plus } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { Avatar } from '@/components/avatar/Avatar';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SETTINGS_CARD_CLASS, SETTINGS_SECTION_TITLE_CLASS } from '@/components/settings/settingsRowClasses';
import { Tip } from '@/components/ui/tooltip';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { LoadFailed } from '../components/LoadStates';
import { EngineModelFields, Field } from '../employees/EmployeeForm';
import { employeeApi, type Engine } from '../employees/types';
import { OptionsPicker, type PickerOption } from '../issues/pickers';
import { saveMode, teamMode } from '../modeStore';
import { teamPath } from '../nav';
import { SettingsSection } from '../pages/settings/SettingsLayout';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import { SpaceFields, useSpaceDraft } from '../spaces/SpaceFields';
import {
  applyChoice,
  contentItems,
  createAllChoices,
  templatesApi,
  useTemplateDetail,
  useTemplates,
  type Choice,
  type TeamTemplate,
} from '../templates/model';
import { InstallDialog } from '../templates/InstallDialog';
import { TemplateDetail } from '../templates/TemplateDetail';
import type { TeamSpace } from '../useTeamSpaces';
import { finish } from './onboardingCommon';

interface Runtime {
  engine: Engine;
  model: string;
  effort: string;
}
const NEW_RUNTIME: Runtime = { engine: 'claude', model: '', effort: '' };
/** 模板多于这么多个时下拉里出搜索框 */
const SEARCH_FROM = 6;

/** 「从哪开始」：一行下拉，空白空间 + 模板库，单选；`value` 为空串表示空白空间 */
function StartPicker({
  templates,
  value,
  disabled,
  onChange,
}: {
  templates: TeamTemplate[];
  value: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const iconClass = 'shrink-0 text-[var(--text-secondary)]';
  const blankIcon = <Plus size={15} strokeWidth={1.8} aria-hidden className={iconClass} />;
  const tplIcon = <LayoutTemplate size={15} strokeWidth={1.8} aria-hidden className={iconClass} />;
  const options: PickerOption[] = [
    { value: '', label: t('onboarding.blank'), icon: blankIcon },
    ...templates.map((tpl) => ({ value: tpl.id, label: tpl.name, icon: tplIcon })),
  ];
  const current = templates.find((tpl) => tpl.id === value);
  return (
    <OptionsPicker
      ariaLabel={t('onboarding.startTitle')}
      options={options}
      selected={[value]}
      onSelect={onChange}
      searchable={templates.length >= SEARCH_FROM}
      width="w-[var(--radix-popover-trigger-width)]"
      trigger={
        // 和模型选择同款的胶囊下拉
        <button
          type="button"
          disabled={disabled}
          className="flex h-10 w-full max-w-[420px] items-center gap-2 rounded-full border border-[var(--border-default)] bg-[var(--settings-input-bg)] px-3 text-left text-13 text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover-soft)] disabled:cursor-default disabled:opacity-50"
        >
          {current ? tplIcon : blankIcon}
          <span className="min-w-0 flex-1 truncate">{current?.name ?? t('onboarding.blank')}</span>
          <ChevronDown size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        </button>
      }
    />
  );
}

export function TeamOnboarding() {
  const { t, i18n } = useTranslation('teamSpaces');
  const { t: tt } = useTranslation('teamTemplates');
  const navigate = useNavigate();
  const back = (useLocation().state as { back?: string } | null)?.back ?? '/cc-agent';
  const { dataOwnerId } = useAuth();
  const draft = useSpaceDraft();
  const { templates, loading, loadError, refresh } = useTemplates();
  /** 起点：空串 = 空白空间，否则是选中的模板 id */
  const [templateId, setTemplateId] = useState('');
  /** 这一页建好的团队空间（后面哪步失败时重试不再重复建） */
  const [space, setSpace] = useState<TeamSpace | null>(null);
  const [installed, setInstalled] = useState(false);
  const [bindingChoices, setBindingChoices] = useState<Record<string, Choice> | null>(null);
  const [amadeusOn, setAmadeusOn] = useState(true);
  /** Amadeus 和模板里的数字员工共用的引擎、模型、思考强度 */
  const [runtime, setRuntime] = useState(NEW_RUNTIME);
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const isMac = window.electronAPI?.platform === 'darwin';
  const template = templates.find((tpl) => tpl.id === templateId) ?? null;
  /** 选了模板时模板里要装的项（模板内 key），默认全选；取消一项时离不开它的一起取消，勾回时它离不开的一起勾上 */
  const { template: detail } = useTemplateDetail(templateId);
  const content = detail?.id === templateId ? detail.content : undefined;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => setSelected(new Set(contentItems(content).map((i) => i.key))), [content]);
  const toggle = (key: string, on: boolean) =>
    setSelected((cur) => {
      const choices: Record<string, Choice> = Object.fromEntries(
        contentItems(content).map((i) => [i.key, cur.has(i.key) ? { action: 'create', name: i.name } : { action: 'skip' }]),
      );
      const next = applyChoice(choices, detail?.needs ?? {}, key, on ? { action: 'create', name: '' } : { action: 'skip' }, (k) => ({
        action: 'create',
        name: k,
      }));
      return new Set(Object.keys(next).filter((k) => next[k].action !== 'skip'));
    });
  const pickedEmployees = useMemo(
    () => contentItems(content).filter((i) => i.kind === 'employee' && selected.has(i.key)).length,
    [content, selected],
  );

  const done = (path: string) => void finish().then(() => navigate(path, { replace: true }));

  const adopt = (created: TeamSpace) => {
    // 先把新空间写进列表缓存：TeamLayout 发现当前空间不在列表里会把人弹回 Solo，等重取回来就晚了
    teamQueryClient.setQueryData(spaceListOptions().queryKey, (prev) =>
      prev?.some((s) => s.id === created.id) ? prev : [...(prev ?? []), created],
    );
    void teamQueryClient.invalidateQueries({ queryKey: spaceListOptions().queryKey });
    saveMode(dataOwnerId, teamMode(created.id));
    setSpace(created);
  };

  const needsInstall = templateId !== '' && !installed && selected.size > 0;
  const needsRuntime = (needsInstall && pickedEmployees > 0) || amadeusOn;
  // 选了模板就等快照到了再建（要按勾选装）
  const canSubmit =
    !busy && (space !== null || draft.valid) && (!needsRuntime || runtime.model !== '') && (templateId === '' || !!content);

  const finishSpace = async (target: TeamSpace) => {
    if (!amadeusOn) return done(teamPath(target.id, 'issues'));
    try {
      const bea = await employeeApi.enableKwork(target.id, {
        ...runtime,
        language: i18n.language.startsWith('zh') ? 'zh' : 'en',
      });
      done(teamPath(target.id, `chat?employee=${encodeURIComponent(bea.id)}`));
    } catch (e) {
      setFailure(t('onboarding.amadeusFailed', { name: target.name, reason: decodeTeamError(e).message }));
    }
  };

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setFailure('');
    try {
      let target = space;
      if (!target) {
        target = await draft.create();
        if (!target) return;
        adopt(target);
      }
      if (needsInstall) {
        try {
          const choices = createAllChoices(content, runtime, selected);
          const needsBinding = [...(content?.workflows ?? []), ...(content?.views ?? []), ...(content?.autopilots ?? [])]
            .some((item) => selected.has(item.key) && item.bindings?.length);
          if (needsBinding) {
            setBindingChoices(choices);
            return;
          }
          await templatesApi.install(templateId, target.id, choices);
          setInstalled(true);
        } catch (e) {
          const reason = tt(`errors.${decodeTeamError(e).code}`, { defaultValue: tt('errors.generic') });
          return setFailure(t('onboarding.installFailed', { name: target.name, reason }));
        }
      }
      await finishSpace(target);
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || space !== null;
  const leave = () => (space ? done(teamPath(space.id, 'issues')) : done(back));
  const employeeCount = (amadeusOn ? 1 : 0) + (template ? pickedEmployees : 0);
  const name = draft.name.trim() || space?.name || '';
  const summary = [
    name || t('onboarding.unnamed'),
    employeeCount ? t('onboarding.summaryEmployees', { count: employeeCount }) : t('onboarding.summaryNoEmployees'),
    template && selected.size > 0 && t('onboarding.summaryTemplate', { name: template.name }),
  ].filter(Boolean);

  const start = (
    <div className={SETTINGS_CARD_CLASS}>
      <Field
        label={t('onboarding.startTitle')}
        hint={
          loadError ? undefined : loading ? tt('loading') : template ? t('onboarding.libraryCount', { count: templates.length }) : undefined
        }
      >
        <StartPicker templates={templates} value={templateId} disabled={locked} onChange={setTemplateId} />
        {loadError && (
          <div className="mt-2">
            <LoadFailed onRetry={refresh} />
          </div>
        )}
      </Field>
    </div>
  );

  const form = (
    <>
      {/* 不用 SettingsSection：它按标题给整节起名，会和输入框同名（都叫「名称」） */}
      <div className="flex flex-col gap-3">
        <h3 className={SETTINGS_SECTION_TITLE_CLASS}>{t('create.name')}</h3>
        <div className={cn(SETTINGS_CARD_CLASS, 'gap-4 p-4')}>
          <SpaceFields draft={draft} disabled={locked} hideLabel />
        </div>
      </div>

      <SettingsSection title={t('onboarding.assistant')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)] overflow-hidden')}>
          <div className="flex items-center gap-3 px-4 py-3.5">
            {/* 和服务端启用时写入的默认头像（builtin/amadeus-avatar.webp）是同一张图 */}
            <Avatar kind="employee" name="Kwork" avatar="preset:steins-gate/kurisu" size="md" />
            <span className="min-w-0 flex-1 text-14 font-medium text-[var(--text-primary)]">Kwork</span>
            <Switch checked={amadeusOn} disabled={busy} aria-label={t('onboarding.amadeus.enable')} onCheckedChange={setAmadeusOn} />
          </div>
          {needsRuntime && (
            <EngineModelFields
              engine={runtime.engine}
              model={runtime.model}
              effort={runtime.effort}
              disabled={busy}
              onChange={(p) => setRuntime((v) => ({ ...v, ...p }))}
            />
          )}
        </div>
      </SettingsSection>
    </>
  );

  return (
    <div className="relative flex h-screen flex-col bg-[var(--settings-bg)] text-foreground">
      <div className="absolute inset-x-0 top-0 h-[46px]" style={WINDOW_DRAG_STYLE} />
      {!isMac && (
        <div className="absolute right-0 top-0 z-50 flex h-[46px] items-center pr-2" style={WINDOW_NO_DRAG_STYLE}>
          <WindowControls />
        </div>
      )}
      {space && template && bindingChoices && (
        <InstallDialog spaceId={space.id} template={template} open initialChoices={bindingChoices}
          onOpenChange={(open) => { if (!open) setBindingChoices(null); }}
          onInstalled={() => {
            setBindingChoices(null);
            setInstalled(true);
            setBusy(true);
            void finishSpace(space).finally(() => setBusy(false));
          }}
        />
      )}
      <main className="min-h-0 flex-1 overflow-y-auto px-6 pt-[46px] [scrollbar-gutter:stable]" aria-label={t('onboarding.label')}>
        <form
          className="mx-auto flex w-full min-w-0 max-w-[920px] flex-col gap-6 px-1 pb-16"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {/* 标题和应用设置同款：返回箭头 + 24 号字 */}
          <div className="flex items-center gap-2.5 pt-7">
            <Tip text={t('onboarding.back')} side="bottom">
              <button
                type="button"
                aria-label={t('onboarding.back')}
                disabled={busy}
                onClick={leave}
                style={WINDOW_NO_DRAG_STYLE}
                className="-ml-1.5 flex h-7 w-7 items-center justify-center rounded-full text-[var(--settings-back-icon)] transition-[color,background-color,transform] hover:bg-titlebar-button-hover hover:text-[var(--settings-back-text)] active:scale-[0.98] disabled:opacity-50"
              >
                <ArrowLeft size={20} />
              </button>
            </Tip>
            <h1 className="truncate text-24 font-medium leading-[1.1] text-[var(--settings-back-text)]">{t('onboarding.title')}</h1>
          </div>
          {start}
          {template ? (
            <TemplateDetail
              key={template.id}
              template={template}
              contentsTitle={<>{t('onboarding.templateContents')}{content && (
                <span className="ml-2 text-12 font-normal text-[var(--text-tertiary)]">
                  {tt('selectionCount', { picked: selected.size, total: contentItems(content).length })}
                </span>
              )}</>}
              contentsAction={content && (
                <Button type="button" size="sm" variant="secondary" disabled={locked || !selected.size}
                  onClick={() => setSelected(new Set())}>{tt('clearSelection')}</Button>
              )}
              selection={{ selected, onToggle: toggle, disabled: locked }}
            >
              {form}
            </TemplateDetail>
          ) : (
            form
          )}
          <div className="flex flex-col gap-2.5 pt-2">
            {(draft.formError || failure) && (
              <div role="alert" className="flex flex-col gap-0.5 rounded-lg bg-[var(--warning-bg-soft)] px-3.5 py-2.5 text-13">
                <p className="text-[var(--text-primary)]">{failure || draft.formError}</p>
                {failure && <p className="text-12 text-[var(--text-secondary)]">{t('onboarding.failedHint')}</p>}
              </div>
            )}
            <div className="flex items-center gap-2.5">
              <p className="min-w-0 flex-1 truncate text-12 text-[var(--text-secondary)]" data-testid="onboarding-summary">
                {summary.join(' · ')}
              </p>
              <Button type="button" variant="secondary" size="md" disabled={busy} onClick={leave}>
                {space ? t('onboarding.enterSpace') : t('common.cancel')}
              </Button>
              <Button type="submit" variant="cta" size="md" disabled={!canSubmit} loading={busy}>
                {t(space ? 'onboarding.retry' : 'onboarding.create')}
              </Button>
            </div>
          </div>
        </form>
      </main>
    </div>
  );
}
