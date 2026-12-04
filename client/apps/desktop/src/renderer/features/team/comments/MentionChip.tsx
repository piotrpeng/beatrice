/**
 * 提及 chip：成员 / 数字员工 / 小队 / 任务 / 项目 / 目标 / 自动化 / @all。数字员工 → 员工详情，小队 → 小队详情，任务 → 任务详情，
 * 项目 → 项目详情，自动化 → 自动化详情；成员和 @all 只显示。已发评论（TeamMarkdown）和评论框里的提及都用它。
 * 照 Multica：人和小队显示写评论那一刻的名字（label）；任务实时取状态、编号和标题，项目实时取图标和名称，取不到时显示 label。
 * 任务、项目、数字员工、成员停一会儿弹悬停卡片（MentionHoverCard）。
 */
import { useQuery } from '@tanstack/react-query';
import { type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useInRouterContext, useNavigate, useParams } from 'react-router-dom';

import { cn } from '@/lib/utils';

import { HoverCard } from '../components/HoverCard';
import { useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import type { MentionKind } from '../issues/mentions';
import { teamPath } from '../nav';
import { ProjectIcon } from '../projects/pickers';
import { teamQueryClient } from '../query/client';
import { goalDetailOptions } from '../query/pageQueries';
import { decodeTeamError } from '../api';
import { issueDetailOptions } from '../query/issueDetail';
import { GoalStatusIcon } from '../goals/GoalBits';
import { mentionCard } from './MentionHoverCard';


const PAGE: Partial<Record<MentionKind, string>> = {
  employee: 'employees',
  squad: 'squads',
  issue: 'issues',
  project: 'projects',
  goal: 'goals',
  autopilot: 'autopilots',
};

const CHIP = 'inline rounded bg-[var(--surface-chip)] px-1 py-px font-medium text-[var(--text-primary)]';

export function mentionPath(spaceId: string, kind: MentionKind, id: string): string | null {
  const page = PAGE[kind];
  return page && spaceId ? teamPath(spaceId, `${page}/${encodeURIComponent(id)}`) : null;
}

/** `spaceId`：团队外壳外面（Solo 聊天）没有路由里的空间，由调用方给 */
type ChipProps = { kind: MentionKind; id: string; label: string; className?: string; spaceId?: string };

function IssueChipContent({ id, label }: { id: string; label: string }) {
  const catalog = useIssueCatalog();
  const issue = useQuery({
    ...issueDetailOptions(id),
    refetchOnWindowFocus: (query) => query.state.status === 'error'
      && ![403, 404].includes(decodeTeamError(query.state.error).status) ? 'always' : false,
  }, teamQueryClient).data;
  if (!issue?.id) return <>{label}</>;
  return (
    <span className="inline-flex max-w-[min(18rem,100%)] items-center gap-1 align-bottom">
      <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
      <span className="shrink-0">{issue.identifier}</span>
      <span className="min-w-0 truncate font-normal">{issue.title}</span>
    </span>
  );
}

function ProjectChipContent({ id, label }: { id: string; label: string }) {
  const project = useIssueCatalog().projects.find((p) => p.id === id);
  return (
    <span className="inline-flex max-w-[min(18rem,100%)] items-center gap-1 align-bottom">
      <ProjectIcon value={project?.icon ?? ''} size={13} />
      <span className="min-w-0 truncate">{project?.title || label}</span>
    </span>
  );
}

function GoalChipContent({ id, label }: { id: string; label: string }) {
  const goal = useQuery(goalDetailOptions(useIssueCatalog().spaceId, id), teamQueryClient).data;
  if (!goal?.id) return <>{label}</>;
  return (
    <span className="inline-flex max-w-[min(18rem,100%)] items-center gap-1 align-bottom">
      <GoalStatusIcon status={goal.status} />
      <span className="min-w-0 truncate">{goal.title}</span>
    </span>
  );
}

function chipText({ kind, id, label }: ChipProps): ReactNode {
  if (kind === 'issue') return <IssueChipContent id={id} label={label} />;
  if (kind === 'project') return <ProjectChipContent id={id} label={label} />;
  if (kind === 'goal') return <GoalChipContent id={id} label={label} />;
  return label;
}

function withCard(props: ChipProps, chip: ReactNode) {
  const card = mentionCard(props.kind, props.id, props.label);
  return card ? (
    <HoverCard label={props.label} card={card}>
      {chip}
    </HoverCard>
  ) : (
    <>{chip}</>
  );
}

function RoutedChip({ kind, id, label, className, spaceId: given }: ChipProps) {
  const navigate = useNavigate();
  const routeSpace = useParams<{ spaceId: string }>().spaceId ?? '';
  const spaceId = given ?? routeSpace;
  const to = mentionPath(spaceId, kind, id);
  if (!to) return <PlainChip kind={kind} id={id} label={label} className={className} />;
  const go = (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    navigate(to);
  };
  return withCard(
    { kind, id, label },
    <span
      role="link"
      tabIndex={0}
      data-mention={kind}
      className={cn(className ?? CHIP, 'cursor-pointer hover:underline')}
      onClick={go}
      onKeyDown={(e) => {
        if (e.key === 'Enter') go(e);
      }}
    >
      {chipText({ kind, id, label })}
    </span>,
  );
}

function PlainChip(props: ChipProps) {
  return withCard(
    props,
    <span data-mention={props.kind} className={props.className ?? CHIP}>
      {chipText(props)}
    </span>,
  );
}

/** `className` 替换默认样式（评论框底色层里不能有内边距，否则和输入框文字错位） */
export function MentionChip(props: ChipProps) {
  return useInRouterContext() ? <RoutedChip {...props} /> : <PlainChip {...props} />;
}
