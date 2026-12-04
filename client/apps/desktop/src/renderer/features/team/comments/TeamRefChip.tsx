/**
 * 团队外壳外面（Solo 聊天回复）的任务 / 项目 / 目标引用 `[文字](mention://issue|project|goal/<id>)`：Solo 没有「当前空间」，
 * 先按 id 取到它所在的空间，再挂那个空间的字典画同一个 {@link MentionChip}（悬停卡片、点了进 Team 的详情页）。
 * 取不到（没权限、删了、团队工具关了）只显示链接文字。
 */
import { useQuery } from '@tanstack/react-query';

import { IssueCatalogProvider } from '../issues/catalog';
import { teamRefOptions, type TeamRefKind } from '../issues/issueRefs';
import { teamQueryClient } from '../query/client';
import { MentionChip } from './MentionChip';

const TEAM_REF_RE = /^mention:\/\/(issue|project|goal)\/([0-9A-Za-z_-]+)$/;

export function teamRefFromHref(href: string): { kind: TeamRefKind; id: string } | null {
  const m = TEAM_REF_RE.exec(href);
  return m ? { kind: m[1] as TeamRefKind, id: m[2] } : null;
}

export function TeamRefChip({ kind, id, label }: { kind: TeamRefKind; id: string; label: string }) {
  const spaceId = useQuery(teamRefOptions(kind, id), teamQueryClient).data?.spaceId;
  if (!spaceId) return <span data-team-ref={kind}>{label}</span>;
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <MentionChip kind={kind} id={id} label={label} spaceId={spaceId} />
    </IssueCatalogProvider>
  );
}
