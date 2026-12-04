/**
 * 团队模板的展示件，设置·团队模板和新建团队空间页共用，两边看到的同一个模板长得一样：
 * - `TemplateRow`：模板库列表里的一行
 * - `TemplateDetail`：取详情接口的快照，上面是身份卡（名称、描述、发布信息和各类数量），
 *   下面按数字员工 / 小队 / Skill / 工作流 / 快捷操作 / 标签 / 共享视图 / 自动化逐类列出模板里的每一项
 */
import { LayoutTemplate, Users } from 'lucide-react';
import { useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Avatar, AVATAR_SIZE_PX, type AvatarSize } from '@/components/avatar/Avatar';
import { AvatarCollage, type CollageFace } from '@/components/avatar/AvatarCollage';
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_LABEL_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';

import { ProjectIcon } from '../projects/ProjectIcon';
import { scheduleSummary } from '../autopilots/autopilotData';
import { LoadFailed } from '../components/LoadStates';
import { LabelDot, useStatusLabel } from '../issues/pickers';
import { SettingsSection } from '../pages/settings/SettingsLayout';
import {
  useTemplateDetail,
  type TeamTemplate,
  type TemplateActorRef,
  type TemplateContent,
  type TemplateEmployee,
  type TemplateSquad,
  type TemplateKind,
} from './model';
import { templateCounts } from './TemplateCard';

const SECTIONS: { kind: TemplateKind; field: keyof TemplateContent }[] = [
  { kind: 'employee', field: 'employees' },
  { kind: 'squad', field: 'squads' },
  { kind: 'skill', field: 'skills' },
  { kind: 'skill_label', field: 'skill_labels' },
  { kind: 'project', field: 'projects' },
  { kind: 'goal', field: 'goals' },
  { kind: 'workflow', field: 'workflows' },
  { kind: 'quick_action', field: 'quick_actions' },
  { kind: 'label', field: 'labels' },
  { kind: 'view', field: 'views' },
  { kind: 'autopilot', field: 'autopilots' },
];

export function TemplateIcon({ size = 36, className }: { size?: number; className?: string }) {
  return (
    <span
      className={cn('flex shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface-chip)] text-[var(--text-secondary)]', className)}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <LayoutTemplate size={Math.round(size * 0.45)} />
    </span>
  );
}

/** 「5 名数字员工 · 3 个 Skill」 */
export function useCountLine() {
  const { t } = useTranslation('teamTemplates');
  return (tpl: TeamTemplate) =>
    templateCounts(tpl)
      .map(({ kind, n }) => t(`count.${kind}`, { count: n }))
      .join(' · ');
}

/** 模板库列表里的一行：第二行写描述，右侧写数量和来源；`aria-current` 标出正在看详情的那行 */
export function TemplateRow({ template, className, ...rest }: { template: TeamTemplate } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const { t } = useTranslation('teamTemplates');
  const countLine = useCountLine();
  return (
    <button
      type="button"
      aria-label={template.name}
      className={cn(
        'flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors',
        'enabled:hover:bg-[var(--surface-hover)] aria-[current=true]:bg-[var(--surface-chip)]',
        className,
      )}
      {...rest}
    >
      <TemplateIcon />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-13 font-medium text-[var(--text-primary)]">{template.name}</span>
        <span className="block truncate text-12 text-[var(--text-tertiary)]">{template.description || countLine(template)}</span>
      </span>
      <span className="hidden shrink-0 flex-col items-end text-12 text-[var(--text-tertiary)] sm:flex">
        <span>{countLine(template)}</span>
        {template.source_space_name && <span>{t('card.from', { name: template.source_space_name })}</span>}
      </span>
    </button>
  );
}

/** 模板的身份卡（和设置页顶部的用户卡同款）：图标、名称、说明、一行灰字 */
function HeroCard({ icon, title, description, meta }: { icon: ReactNode; title: string; description?: string; meta?: string }) {
  return (
    <div className="flex w-full items-center gap-[14px] rounded-xl border border-[var(--settings-profile-card-border)] bg-[var(--settings-profile-card-bg)] p-5">
      {icon}
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-18 font-medium leading-[1.2] text-[var(--settings-profile-name)]">{title}</h2>
        {description && <p className="mt-1 text-13 text-[var(--text-secondary)]">{description}</p>}
        {meta && <p className="mt-1 text-12 text-[var(--text-tertiary)]">{meta}</p>}
      </div>
    </div>
  );
}

function employeeFace({ key, name, avatar }: TemplateEmployee): CollageFace {
  return { key, kind: 'employee', name, avatar };
}

/** 模板头部：员工头像拼图、名称、描述和发布信息 */
function TemplateHero({ template, content }: { template: TeamTemplate; content?: TemplateContent }) {
  const { t } = useTranslation('teamTemplates');
  const countLine = useCountLine();
  const faces = (content?.employees ?? []).slice(0, 3).map(employeeFace);
  const meta = [
    template.published_by_name && t('card.by', { name: template.published_by_name }),
    template.source_space_name && t('card.from', { name: template.source_space_name }),
    t('card.installs', { count: template.install_count ?? 0 }),
    countLine(template),
  ].filter(Boolean);
  const icon = faces.length ? (
    <AvatarCollage faces={faces} px={48} singleIcon={LayoutTemplate} />
  ) : (
    <TemplateIcon size={48} />
  );
  return <HeroCard icon={icon} title={template.name} description={template.description} meta={meta.join(' · ')} />;
}

function Chip({ children, warn }: { children: ReactNode; warn?: boolean }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-12',
        warn ? 'bg-[var(--warning-bg-soft)] text-[var(--warning-fg)]' : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
      )}
    >
      {children}
    </span>
  );
}

function ListCard({ children }: { children: ReactNode }) {
  return <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)] overflow-hidden')}>{children}</div>;
}

function Item({
  icon,
  title,
  badge,
  lead,
  className,
  children,
}: {
  icon: ReactNode;
  title: string;
  badge?: ReactNode;
  /** 最前面的勾（挑着装时） */
  lead?: ReactNode;
  className?: string | false;
  children?: ReactNode;
}) {
  return (
    <div className={cn('flex items-start gap-3 px-3.5 py-3', className)}>
      {lead && <span className="flex h-8 items-center">{lead}</span>}
      <span className="flex size-8 shrink-0 items-center justify-center">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-13 font-medium text-[var(--text-primary)]">
          {title}
          {badge}
        </div>
        {children}
      </div>
    </div>
  );
}

const Desc = ({ text }: { text?: string }) => (text ? <p className="text-12 text-[var(--text-secondary)]">{text}</p> : null);
const Meta = ({ children }: { children: ReactNode }) => (
  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-12 text-[var(--text-tertiary)]">{children}</div>
);

/** 挑着装时每项前面的勾：`selected` 不给就不画 */
export interface TemplateSelection {
  selected: Set<string>;
  onToggle: (key: string, on: boolean) => void;
  disabled?: boolean;
}

/** 角色的「指令」原文，默认收起（原生 details 换成按钮 + Collapse） */
function InstructionsDisclosure({ text, show, hide }: { text: string; show: string; hide: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-12">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="block cursor-pointer select-none text-left font-medium text-[var(--text-primary)]"
      >
        {open ? hide : show}
      </button>
      <Collapse open={open}>
        <p className="mt-1.5 whitespace-pre-wrap rounded-md bg-[var(--surface-chip)] px-2.5 py-2 text-[var(--text-secondary)]">{text}</p>
      </Collapse>
    </div>
  );
}

/** 快照里每一类逐项列出 */
function TemplateContents({ content, narrow, selection }: { content: TemplateContent; narrow?: boolean; selection?: TemplateSelection }) {
  const { t } = useTranslation('teamTemplates');
  const pick = (key: string, name: string) =>
    selection ? (
      <input
        type="checkbox"
        className="shrink-0"
        aria-label={t('detail.include', { name })}
        checked={selection.selected.has(key)}
        disabled={selection.disabled}
        onChange={(e) => selection.onToggle(key, e.target.checked)}
      />
    ) : null;
  const dim = (key: string) => !!selection && !selection.selected.has(key) && 'opacity-60';
  const { t: ta } = useTranslation('teamAutopilots');
  const { t: tg } = useTranslation('teamGoals');
  const workflows = new Map((content.workflows ?? []).map((w) => [w.key, w]));
  const statusLabel = useStatusLabel();
  const employees = content.employees ?? [];
  const byKey = new Map(employees.map((e) => [e.key, e]));
  const skillLabels = new Map((content.skill_labels ?? []).map((l) => [l.key, l]));
  const skillName = new Map((content.skills ?? []).map((s) => [s.key, s.name]));
  const squadByKey = new Map((content.squads ?? []).map((q) => [q.key, q]));

  const person = (e: TemplateEmployee | undefined) =>
    e ? (
      <span className="inline-flex items-center gap-1">
        <Avatar kind="employee" name={e.name} avatar={e.avatar} size="xs" />
        {e.name}
      </span>
    ) : null;
  const squadIcon = (q: TemplateSquad, size: AvatarSize) => {
    if (!q.avatar) {
      const keys = new Set([q.leader_key, ...(q.members ?? []).map((m) => m.employee_key)]);
      const faces = [...keys]
        .map((key) => key ? byKey.get(key) : undefined)
        .filter((e) => e !== undefined)
        .slice(0, 3)
        .map(employeeFace);
      if (faces.length) return <AvatarCollage faces={faces} px={AVATAR_SIZE_PX[size]} singleIcon={Users} />;
    }
    return <Avatar kind="squad" name={q.name} avatar={q.avatar} size={size} />;
  };
  const squad = (q: TemplateSquad | undefined) =>
    q ? (
      <span className="inline-flex items-center gap-1">
        {squadIcon(q, 'xs')}
        {q.name}
      </span>
    ) : null;
  const actor = (ref?: TemplateActorRef) =>
    !ref?.key ? null : ref.type === 'squad' ? squad(squadByKey.get(ref.key)) : person(byKey.get(ref.key));

  const simpleList = (items: { key: string; name: string }[]) => (
    <ListCard>
      {items.map((item) => (
        <Item key={item.key} lead={pick(item.key, item.name)} className={dim(item.key)} icon={<TemplateIcon size={28} />} title={item.name} />
      ))}
    </ListCard>
  );

  const render: Record<TemplateKind, () => ReactNode> = {
    employee: () => (
      <div className={cn('grid gap-2.5', !narrow && 'sm:grid-cols-2')}>
        {employees.map((e) => (
          <div key={e.key} className={cn(SETTINGS_CARD_CLASS, 'gap-2 p-3.5', dim(e.key))} data-testid="template-employee">
            <div className="flex items-center gap-2.5">
              {pick(e.key, e.name)}
              <Avatar kind="employee" name={e.name} avatar={e.avatar} size="md" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-13 font-medium text-[var(--text-primary)]">{e.name}</div>
                {e.description && <div className="line-clamp-2 text-12 text-[var(--text-secondary)]">{e.description}</div>}
              </div>
            </div>
            {(e.skill_keys?.length || e.env_keys?.length) ? (
              <div className="flex flex-wrap gap-1.5">
                {(e.skill_keys ?? []).map((k) => skillName.get(k) && <Chip key={k}>{skillName.get(k)}</Chip>)}
                {e.env_keys?.length ? <Chip warn>{t('detail.fillEnv', { names: e.env_keys.join('、') })}</Chip> : null}
              </div>
            ) : null}
            {e.instructions && (
              <InstructionsDisclosure text={e.instructions} show={t('detail.showInstructions')} hide={t('detail.hideInstructions')} />
            )}
          </div>
        ))}
      </div>
    ),
    squad: () => (
      <ListCard>
        {(content.squads ?? []).map((q) => {
          const members = (q.members ?? []).map((m) => byKey.get(m.employee_key ?? '')).filter(Boolean) as TemplateEmployee[];
          return (
            <Item key={q.key} lead={pick(q.key, q.name)} className={dim(q.key)} icon={squadIcon(q, 'sm')} title={q.name}>
              <Desc text={q.description} />
              <Meta>
                {q.leader_key && (
                  <>
                    {t('detail.leader')} {person(byKey.get(q.leader_key))}
                  </>
                )}
                {members.length > 0 && <span>· {t('detail.members', { names: members.map((m) => m.name).join('、') })}</span>}
              </Meta>
            </Item>
          );
        })}
      </ListCard>
    ),
    skill: () => (
      <ListCard>
        {(content.skills ?? []).map((s) => {
          const users = employees.filter((e) => e.skill_keys?.includes(s.key));
          return (
            <Item key={s.key} lead={pick(s.key, s.name)} className={dim(s.key)} icon={<TemplateIcon size={28} />} title={s.name}>
              <Desc text={s.description} />
              {!!s.label_keys?.length && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {s.label_keys.map((key) => {
                    const label = skillLabels.get(key);
                    return label && <Chip key={key}><LabelDot color={label.color} />{label.name}</Chip>;
                  })}
                </div>
              )}
              {(s.files?.length || users.length > 0) && (
                <Meta>
                  {s.files?.length ? <span>{t('detail.files', { count: s.files.length })}</span> : null}
                  {users.length > 0 && <span>{s.files?.length ? '· ' : ''}{t('detail.usedBy', { names: users.map((u) => u.name).join('、') })}</span>}
                </Meta>
              )}
            </Item>
          );
        })}
      </ListCard>
    ),
    project: () => (
      <ListCard>
        {(content.projects ?? []).map((p) => {
          const wf = p.workflow_key ? workflows.get(p.workflow_key) : undefined;
          return (
            <Item key={p.key} lead={pick(p.key, p.title)} className={dim(p.key)} icon={<ProjectIcon value={p.icon ?? ''} size={18} />} title={p.title}>
              <Desc text={p.description} />
              {(p.lead_key || wf) && (
                <Meta>
                  {p.lead_key && (
                    <>
                      {t('detail.lead')} {person(byKey.get(p.lead_key))}
                    </>
                  )}
                  {wf && <span>{p.lead_key ? '· ' : ''}{t('detail.workflow', { name: wf.name })}</span>}
                </Meta>
              )}
              {wf?.steps?.length ? (
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  {wf.steps.map((s, i) => (
                    <span key={s.status_key} className="inline-flex items-center gap-1">
                      {i > 0 && <span className="text-11 text-[var(--text-tertiary)]">→</span>}
                      <Chip>{s.status?.name ?? statusLabel(undefined, s.status_key)}</Chip>
                    </span>
                  ))}
                </div>
              ) : null}
            </Item>
          );
        })}
      </ListCard>
    ),
    goal: () => (
      <ListCard>
        {(content.goals ?? []).map((g) => (
          <Item key={g.key} lead={pick(g.key, g.title)} className={dim(g.key)} icon={<TemplateIcon size={28} />} title={g.title}>
            <Desc text={g.description} />
            {actor(g.owner) && (
              <Meta>
                {t('detail.owner')} {actor(g.owner)}
              </Meta>
            )}
            {g.done_when ? (
              <div className="mt-1.5 text-12 text-[var(--text-secondary)]">
                <span>{tg('section.done_when')}：</span>
                <span className="whitespace-pre-wrap break-words">{g.done_when}</span>
              </div>
            ) : null}
          </Item>
        ))}
      </ListCard>
    ),
    workflow: () => (
      <ListCard>
        {(content.workflows ?? []).map((w) => (
          <Item key={w.key} lead={pick(w.key, w.name)} className={dim(w.key)} icon={<TemplateIcon size={28} />} title={w.name}>
            <Desc text={w.description} />
            <Meta>{(w.steps ?? []).map((step) => step.status?.name ?? statusLabel(undefined, step.status_key)).join(' → ')}</Meta>
          </Item>
        ))}
      </ListCard>
    ),
    quick_action: () => (
      <ListCard>
        {(content.quick_actions ?? []).map((q) => (
          <Item key={q.key} lead={pick(q.key, q.name)} className={dim(q.key)} icon={<TemplateIcon size={28} />} title={q.name}>
            <Desc text={q.description} />
            {q.target_key && <Meta>{t('detail.assignee')} {actor({ type: q.target_type, key: q.target_key })}</Meta>}
            <Desc text={q.prompt} />
          </Item>
        ))}
      </ListCard>
    ),
    skill_label: () => (
      <ListCard>
        {(content.skill_labels ?? []).map((label) => (
          <Item key={label.key} lead={pick(label.key, label.name)} className={dim(label.key)}
            icon={<LabelDot color={label.color} />} title={label.name}>
            <Desc text={label.description} />
          </Item>
        ))}
      </ListCard>
    ),
    label: () => simpleList(content.labels ?? []),
    view: () => simpleList(content.views ?? []),
    autopilot: () => (
      <ListCard>
        {(content.autopilots ?? []).map((a) => (
          <Item key={a.key} lead={pick(a.key, a.title)} className={dim(a.key)} icon={<TemplateIcon size={28} />} title={a.title} badge={<Chip warn>{t('detail.paused')}</Chip>}>
            <Desc text={a.description} />
            <Meta>
              {(a.triggers ?? []).map((tr) => scheduleSummary(ta, tr.cron_expression ?? null, tr.timezone ?? null)).filter(Boolean).join('；')}
              {actor(a.assignee) && (
                <>
                  <span>·</span> {t('detail.assignee')} {actor(a.assignee)}
                </>
              )}
            </Meta>
          </Item>
        ))}
      </ListCard>
    ),
  };

  return (
    <div className="flex flex-col gap-5">
      {SECTIONS.filter(({ field }) => content[field]?.length && (field !== 'workflows' || !(content.projects || content.goals))).map(({ kind, field }) => (
        <section key={kind} aria-label={t(`kinds.${kind}`)}>
          <h4 className={cn(SETTINGS_ROW_LABEL_CLASS, 'mb-2 flex items-baseline gap-2')}>
            {t(`kinds.${kind}`)}
            <span className="text-12 font-normal text-[var(--text-tertiary)]">{content[field]?.length}</span>
          </h4>
          {render[kind]()}
        </section>
      ))}
    </div>
  );
}

/**
 * 一个模板的完整详情：先用列表里已有的字段画头部，快照取回来后补上各类内容。`narrow` 时数字员工排一列（抽屉里）。
 * `children` 插在头部和内容之间（新建团队空间页把名称、团队助手放在这里）；给了 `contentsTitle` 时内容做成带标题的一节。
 */
export function TemplateDetail({
  template,
  narrow,
  contentsTitle,
  contentsHint,
  contentsAction,
  selection,
  children,
}: {
  template: TeamTemplate;
  narrow?: boolean;
  /** 给了就每项前面画勾，挑着装（新建团队空间页） */
  selection?: TemplateSelection;
  contentsTitle?: ReactNode;
  contentsAction?: ReactNode;
  contentsHint?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation('teamTemplates');
  const { template: detail, loading, loadError, refresh } = useTemplateDetail(template.id);
  const content = detail?.content;
  const body = loadError ? (
    <LoadFailed onRetry={refresh} />
  ) : loading || !content ? (
    <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>
  ) : (
    <TemplateContents content={content} narrow={narrow} selection={selection} />
  );
  return (
    <div className="flex flex-col gap-6">
      <TemplateHero template={detail ?? template} content={content} />
      {children}
      {contentsTitle ? (
        <SettingsSection title={contentsTitle} description={contentsHint} action={contentsAction}>
          {body}
        </SettingsSection>
      ) : (
        body
      )}
    </div>
  );
}
