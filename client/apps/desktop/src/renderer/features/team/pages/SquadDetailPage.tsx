/**
 * 小队详情（照 Multica squad-detail-page）：标题行和其它详情页同一套面包屑「小队 › 名称」，点「小队」回列表；
 * 页头最右「⋯」菜单里是红字「归档小队」。
 * 两栏按用途分：左栏讲「这个小队是谁、守什么规矩」，右栏讲「这个小队现在在干什么」。
 * 左侧一张卡片：48px 头像（可换）、名称（点了就地改）、描述（点了就地改，Esc 放弃、点别处保存），分隔线下是队长 / 成员 / 创建者 / 时间，
 * 再下面是「指引」（见 `SquadInstructions`）。
 * 右侧一张卡片，不分页签：上面「成员」，下面「最近工作」（见 `SquadRecentWork`），整栏一起滚动。宽度不够时两张卡片上下排。
 * 收到本小队的 `squad:*`、`run:*`、`employee:*`、`issue:*` 或 `reset` 重取。
 */
import { MoreHorizontal } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { AccessRadioGroup } from '../components/AccessRadioGroup';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { ActorAvatar, SquadMemberCollage } from '../avatar/ActorAvatar';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { squadDetailOptions, squadKeys, squadMembersOptions, squadStatusOptions } from '../query/pageQueries';
import { AVATAR_SIZE_PX } from '@/components/avatar/Avatar';
import { AvatarControl } from '@/components/avatar/AvatarControl';
import { ZoomableAvatar } from '@/components/avatar/ZoomableAvatar';
import { CopyToSpaceDialog } from '../spaces/CopyToSpaceDialog';
import { SquadInstructions } from '../squads/SquadInstructions';
import { SquadMembersTab } from '../squads/SquadMembersTab';
import { SquadRecentWork } from '../squads/SquadRecentWork';
import {
  formatDate,
  SQUAD_CARD,
  squadErrorText,
  squadPath,
  useEmployees,
  useSquadViewer,
  wireable,
  type Squad,
  type SquadMember,
  type SquadMemberStatus,
  type SquadMemberType,
} from '../squads/squadData';

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="py-1 text-[var(--text-secondary)]">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1.5 py-1 text-[var(--text-primary)]">{children}</dd>
    </>
  );
}

/** 点一下变输入框，回车 / 失焦保存，Esc 放弃。 */
function InlineName({ value, editable, label, onSave }: {
  value: string;
  editable: boolean;
  label: string;
  onSave: (name: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = 'text-lg font-semibold leading-tight text-[var(--msg-assistant-text)]';
  if (!editable || draft === null) {
    return editable ? (
      <button type="button" aria-label={label} title={value} onClick={() => setDraft(value)}
        className={cn(text, '-mx-1 max-w-full self-start truncate rounded px-1 text-left hover:bg-[var(--surface-hover)]')}>{value}</button>
    ) : <span className={text}>{value}</span>;
  }
  const commit = () => {
    if (draft.trim() && draft.trim() !== value) onSave(draft.trim());
    setDraft(null);
  };
  return (
    <input autoFocus aria-label={label} value={draft} maxLength={128}
      className={cn(text, 'w-full rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-1 outline-none')}
      onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
        if (e.key === 'Escape') setDraft(null);
      }} />
  );
}

const NO_MEMBERS: SquadMember[] = [];
const NO_STATUSES: SquadMemberStatus[] = [];

export function SquadDetailPage() {
  const spaceId = useTeamSpaceId();
  return (
    <SquadDetail spaceId={spaceId} />
  );
}

function SquadDetail({ spaceId }: { spaceId: string }) {
  const { t, i18n } = useTranslation('teamSquads');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const squadId = useParams<{ squadId: string }>().squadId ?? '';
  const { isAdmin, members: spaceMembers } = useSquadViewer(spaceId);
  const employees = useEmployees(spaceId);
  const query = useQuery(squadDetailOptions(spaceId, squadId), teamQueryClient);
  const squad: Squad | null = query.data ?? null;
  const missing = query.error ? decodeTeamError(query.error).status === 404 : false;
  /** 非 404 的失败（断网、500）：首次取不到时整页提示并可重试，不再冒充「不存在」 */
  const loadError = query.error && !missing ? { error: query.error } : null;
  const members = useQuery(squadMembersOptions(spaceId, squadId), teamQueryClient).data ?? NO_MEMBERS;
  const statuses = useQuery(squadStatusOptions(spaceId, squadId), teamQueryClient).data ?? NO_STATUSES;
  const [descDraft, setDescDraft] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);

  const base = squadPath(squadId);
  /** 改完让这个小队的详情、成员、状态和列表一起重取 */
  const load = useCallback(() => void teamQueryClient.invalidateQueries({ queryKey: squadKeys.all(spaceId) }), [spaceId]);

  const crumb = (leaf?: ReactNode) => <TeamBreadcrumb segments={[{ label: t('page.title'), to: teamPath(spaceId, 'squads') }]} leaf={leaf} />;

  if (missing || !squad) {
    const backToList = (
      <Button size="sm" compact tone="quiet" onClick={() => navigate(teamPath(spaceId, 'squads'))}>
        {t('detail.backToList')}
      </Button>
    );
    return (
      <TeamPage title={crumb()}>
        {missing ? (
          <LoadFailed title={t('detail.notFoundTitle')} message={t('detail.notFound')}>
            {backToList}
          </LoadFailed>
        ) : loadError !== null ? (
          <LoadFailed
            title={t('detail.loadFailedTitle')}
            message={squadErrorText(t, loadError.error)}
            onRetry={() => void query.refetch()}
          >
            {backToList}
          </LoadFailed>
        ) : (
          <SkeletonDetail aside />
        )}
      </TeamPage>
    );
  }

  const canManage = Boolean(squad.can_manage) && !squad.archived_at;
  const renderDefaultAvatar = (px: number) =>
    squad.member_preview.length > 0 ? <SquadMemberCollage members={squad.member_preview} px={px} /> : null;

  const run = async (fn: () => Promise<unknown>, success: string) => {
    try {
      await fn();
      toast.success(success);
      load();
      return true;
    } catch (error) {
      toast.error(squadErrorText(t, error));
      return false;
    }
  };
  const patch = (body: Record<string, unknown>, success: string) => run(() => teamApi.patch(base, body), success);
  const memberPath = (m: SquadMember) =>
    `${base}/members/${encodeURIComponent(m.member_type)}/${encodeURIComponent(m.member_id)}`;

  const saveDesc = () => {
    if (descDraft === null) return;
    if (descDraft === squad.description) setDescDraft(null);
    else void patch({ description: descDraft }, t('detail.saved')).then((ok) => ok && setDescDraft(null));
  };

  const archive = async (kind: 'archive' | 'delete') => {
    const ok = await confirm({
      title: t(`${kind}.title`),
      description: t(`${kind}.description`, { name: squad.name }),
      confirmText: t(`${kind}.confirm`),
      confirmVariant: 'destructive',
    });
    const path = kind === 'delete' ? `${base}?permanent=true` : base;
    if (ok && await run(() => teamApi.del(path), t(`${kind}.success`))) navigate(teamPath(spaceId, 'squads'));
  };

  /** 点了就移出（照 Multica）；之后重新添加即可，只丢「角色」文字 */
  const remove = (m: SquadMember) => run(() => teamApi.del(memberPath(m)), t('toasts.memberRemoved'));

  return (
    <TeamPage
      title={crumb(
        <>
          <span className="truncate" title={squad.name}>{squad.name}</span>
          {squad.archived_at && (
            <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 font-normal text-[var(--text-secondary)]">
              {t('detail.archived')}
            </span>
          )}
        </>,
      )}
      actions={(squad.can_manage || !squad.archived_at) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary" tone="quiet" compact aria-label={t('detail.menu')}>
              <MoreHorizontal size={16} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!squad.archived_at && (
              <DropdownMenuItem onSelect={() => setCopying(true)}>{t('detail.copyToSpace')}</DropdownMenuItem>
            )}
            {squad.can_manage && !squad.archived_at && (
              <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void archive('archive')}>
                {t('detail.archiveSquad')}
              </DropdownMenuItem>
            )}
            {squad.can_manage && (
              <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void archive('delete')}>
                {t('delete.action')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    >
      <div className="flex min-h-full flex-col gap-4 p-4 lg:h-full lg:flex-row lg:p-6">
        <aside className={cn(SQUAD_CARD, 'flex shrink-0 flex-col lg:w-[300px] lg:overflow-y-auto')}>
          <div className="flex flex-col gap-3 border-b border-[var(--settings-theme-card-border)] p-5">
            {canManage ? (
              <AvatarControl kind="squad" value={squad.avatar} name={squad.name} ariaLabel={t('detail.changeAvatar')}
                onChange={(avatar) => void patch({ avatar }, t('detail.saved'))}
                onReset={() => void patch({ avatar: '' }, t('detail.saved'))}
                renderDefault={renderDefaultAvatar} />
            ) : (
              (!squad.avatar && renderDefaultAvatar(AVATAR_SIZE_PX['2xl'])) ||
                <ZoomableAvatar kind="squad" avatar={squad.avatar} name={squad.name} />
            )}
            <div className="flex min-w-0 flex-col gap-1">
              <InlineName value={squad.name} editable={canManage} label={t('detail.rename')}
                onSave={(name) => void patch({ name }, t('detail.saved'))} />
              {descDraft === null ? (
                canManage ? (
                  <button type="button" aria-label={t('detail.description')} onClick={() => setDescDraft(squad.description)}
                    className={cn('-mx-1 self-start whitespace-pre-wrap break-words rounded px-1 text-left text-13 hover:bg-[var(--surface-hover)]',
                      squad.description ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]')}>
                    {squad.description || t('detail.descriptionEmpty')}
                  </button>
                ) : squad.description ? (
                  <p className="whitespace-pre-wrap break-words text-13 text-[var(--text-secondary)]">{squad.description}</p>
                ) : null
              ) : (
                // 焦点离开整块（不是挪到「取消 / 保存」上）就保存；Esc 放弃
                <div className="flex flex-col gap-2" onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) saveDesc();
                }}>
                  <Textarea rows={4} autoFocus value={descDraft} onChange={setDescDraft} aria-label={t('detail.description')}
                    placeholder={t('detail.descriptionPlaceholder')} onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setDescDraft(null);
                      }
                    }} />
                  <div className="flex justify-end gap-2">
                    <Button size="xs" variant="secondary" onClick={() => setDescDraft(null)}>{t('common.cancel')}</Button>
                    <Button size="xs" variant="cta" onClick={saveDesc}>{t('common.save')}</Button>
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="px-5 py-4">
            <div className="mb-1 text-11 font-medium text-[var(--text-tertiary)]">{t('detail.details')}</div>
            <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-2 text-13">
              <Prop label={t('detail.leader')}>
                <ActorAvatar name={squad.leader_name} type="employee" id={squad.leader_id} hoverCard size="sm" />
                <span className="truncate">{squad.leader_name}</span>
              </Prop>
              <Prop label={t('detail.members')}>{squad.member_count}</Prop>
              <Prop label={t('detail.creator')}>
                <ActorAvatar name={squad.creator_name} type="member" id={squad.creator_id} hoverCard size="sm" />
                <span className="truncate">{squad.creator_name}</span>
              </Prop>
              <Prop label={t('detail.created')}>{formatDate(squad.created_at, i18n.language)}</Prop>
              <Prop label={t('detail.updated')}>{formatDate(squad.updated_at, i18n.language)}</Prop>
            </dl>
          </div>
          <section className="space-y-2 border-t border-[var(--settings-theme-card-border)] px-5 py-4" aria-label={t('handoff.mode')}>
            <h2 className="text-13 font-medium">{t('handoff.mode')}</h2>
            <AccessRadioGroup<Squad['collaboration_mode']>
              compact
              label={t('handoff.mode')}
              options={[
                { value: 'leader', label: t('handoff.leader'), description: t('handoff.leaderDescription') },
                { value: 'direct', label: t('handoff.direct'), description: t('handoff.directDescription') },
              ]}
              value={squad.collaboration_mode ?? 'leader'}
              onChange={(mode) => void patch({ collaboration_mode: mode }, t('handoff.saved'))}
              disabled={!canManage}
            />
          </section>
          <div className="border-t border-[var(--settings-theme-card-border)]">
            <SquadInstructions squadId={squad.id} value={squad.instructions} canManage={canManage}
              onSave={(instructions) => patch({ instructions }, t('toasts.instructionsSaved'))} />
          </div>
        </aside>
        <section className={cn(SQUAD_CARD, 'flex min-w-0 flex-1 flex-col gap-6 p-5 lg:min-h-0 lg:overflow-y-auto')}>
          <SquadMembersTab
            squad={squad}
            members={members}
            statuses={statuses}
            canManage={canManage}
            spaceMembers={spaceMembers}
            employees={wireable(employees, isAdmin)}
            onAdd={(type: SquadMemberType, id: string, role: string) =>
              run(() => teamApi.post(`${base}/members`, { member_type: type, member_id: id, role }), t('toasts.memberAdded'))}
            onRemove={(m) => void remove(m)}
            onRole={(m, role) => void run(() => teamApi.patch(memberPath(m), { role }), t('toasts.roleUpdated'))}
            onMakeLeader={(m) => void patch({ leader_id: m.member_id }, t('toasts.leaderUpdated'))}
          />
          <div className="border-t border-[var(--settings-theme-card-border)] pt-5">
            <SquadRecentWork squad={squad} />
          </div>
        </section>
      </div>
      <CopyToSpaceDialog kind="squad" sourceId={squad.id} sourceName={squad.name} currentSpaceId={spaceId}
        open={copying} onOpenChange={setCopying} />
    </TeamPage>
  );
}
