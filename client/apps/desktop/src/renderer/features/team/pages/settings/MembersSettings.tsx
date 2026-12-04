/**
 * 设置·成员（照 Multica members-tab）：页头右上角「添加成员」（owner/admin），点开弹窗从现有真人用户里搜索，选角色逐个添加，
 * 加完不关；正文是页签「成员 / 分享链接」，每个页签右边放这一栏的操作。
 * - 成员：右边按名字 / 用户名筛；卡片行是头像、名字、「你」徽标、加入时间、角色图标 + 名称、行尾「…」菜单（成员数据没有邮箱，不显示）。
 *   改角色、移除；涉及 owner 的操作只有 owner 能做，自己那行不给菜单。
 * - 分享链接（只有 owner/admin 看得到）：一个空间同时只有一条，显示角色 · 已用次数 · 过期日期和地址，复制、撤销；
 *   右边「生成链接 / 重新生成」点开弹窗选角色和有效期。
 * 没有邮件邀请，也就没有 Multica 的「待接受」页签：Kwork 的用户都由管理员建好，添加即生效。
 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Check, Copy, Link2, MoreHorizontal, Plus, Search, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { matchesPinyin } from '../../employees/activity';
import { ActorAvatar, ActorFace } from '../../avatar/ActorAvatar';
import { ROLE_ICON } from '../../members/MemberBits';
import { useTeamSpaceId } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { memberCandidateOptions, shareLinkListOptions, type Candidate, type ShareLink } from '../../query/pageQueries';
import { spaceErrorText } from '../../spaces/spaceForm';
import { useSpace, type SpaceMember, type SpaceRole } from '../../spaces/useSpace';
import { SelectField } from '@/components/ui/select';
import { Modal } from '../../workflows/parts';
import { SettingsTab } from './SettingsLayout';

const ROLES: SpaceRole[] = ['owner', 'admin', 'member', 'guest'];

function useRoleOptions(includeGuest = false) {
  const { t } = useTranslation('teamSpaces');
  return [
    { value: 'member' as const, label: t('roles.member'), icon: <ROLE_ICON.member size={14} strokeWidth={1.8} aria-hidden />, description: t('members.roleDesc.member') },
    { value: 'admin' as const, label: t('roles.admin'), icon: <ROLE_ICON.admin size={14} strokeWidth={1.8} aria-hidden />, description: t('members.roleDesc.admin') },
    ...(includeGuest ? [{ value: 'guest' as const, label: t('roles.guest'),
      icon: <ROLE_ICON.guest size={14} aria-hidden />, description: t('members.roleDesc.guest') }] : []),
  ];
}

/** 「添加成员」弹窗：搜索 + 角色 + 候选逐个添加，加完不关，可以接着加 */
function AddMemberDialog({ spaceId, open, onOpenChange, onAdded }: {
  spaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: () => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const [q, setQ] = useState('');
  const [role, setRole] = useState<'admin' | 'member' | 'guest'>('member');
  const [guestProjects, setGuestProjects] = useState<string[]>([]);
  const [typed, setTyped] = useState('');
  const [adding, setAdding] = useState<string | null>(null);
  const roleOptions = useRoleOptions(true);

  // 打字停 200ms 才去查
  useEffect(() => {
    const timer = setTimeout(() => setTyped(q.trim()), 200);
    return () => clearTimeout(timer);
  }, [q]);
  const candidates = memberCandidateOptions(spaceId, typed);
  const query = useInfiniteQuery({ ...candidates, enabled: open }, teamQueryClient);
  const found = query.data?.pages.flatMap((page) => page.items) ?? [];

  const listRef = useRef<HTMLUListElement>(null);
  const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } = query;
  useEffect(() => {
    const list = listRef.current;
    if (open && list && list.clientHeight > 0 && list.scrollHeight <= list.clientHeight &&
        hasNextPage && !isFetching && !isFetchNextPageError) {
      void fetchNextPage();
    }
  }, [open, found.length, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);

  const add = async (c: Candidate) => {
    setAdding(c.user_id);
    try {
      if (role === 'guest') {
        await teamApi.put(`/team/v1/spaces/${encodeURIComponent(spaceId)}/guests/${encodeURIComponent(c.user_id)}`, { project_ids: guestProjects });
      } else {
        await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/members`, { user_id: c.user_id, role });
      }
      toast.success(t('members.added', { name: c.display_name }));
      teamQueryClient.setQueryData(candidates.queryKey, (data) => data && ({
        ...data,
        pages: data.pages.map((page) => ({ ...page, items: page.items.filter((item) => item.user_id !== c.user_id) })),
      }));
      onAdded();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    } finally {
      setAdding(null);
    }
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t('members.addTitle')}>
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
          <Input className="w-full" inputClassName="pl-8" value={q} onChange={setQ}
            placeholder={t('members.searchPlaceholder')} ariaLabel={t('members.searchPlaceholder')} />
        </div>
        <SelectField ariaLabel={t('members.roleLabel')} className="w-[120px]" value={role} onValueChange={setRole} options={roleOptions} />
      </div>
      {role === 'guest' && <GuestProjectChoices spaceId={spaceId} value={guestProjects} onChange={setGuestProjects} />}
      <ul ref={listRef} key={typed} className="-mx-2 max-h-64 overflow-auto" onScroll={({ currentTarget: list }) => {
        if (query.hasNextPage && !query.isFetching && list.scrollHeight - list.scrollTop - list.clientHeight < 32) {
          void query.fetchNextPage();
        }
      }}>
        {found.length === 0 && <li className="px-2 py-2 text-13 text-[var(--text-tertiary)]">{t('members.noCandidates')}</li>}
        {found.map((c) => (
          <li key={c.user_id} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-[var(--surface-hover)]">
            <ActorFace size="md" type="member" id={c.user_id} name={c.display_name} avatar={c.avatar} />
            <span className="min-w-0 flex-1 truncate text-13">{c.display_name}</span>
            <Button size="xs" variant="secondary" loading={adding === c.user_id} disabled={adding !== null || (role === 'guest' && guestProjects.length === 0)}
              onClick={() => void add(c)}>
              {t('members.add')}
            </Button>
          </li>
        ))}
      </ul>
      <div className="flex justify-end">
        <Button variant="secondary" onClick={() => onOpenChange(false)}>{t('members.done')}</Button>
      </div>
    </Modal>
  );
}

function GuestProjectChoices({ spaceId, value, onChange }: {
  spaceId: string;
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const query = useQuery({
    queryKey: ['team', 'guest-project-choices', spaceId],
    queryFn: () => teamApi.get<{ id: string; title: string }[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/guest-projects`),
  }, teamQueryClient);
  return <fieldset className="max-h-40 overflow-y-auto rounded border border-[var(--border-default)] p-2">
    <legend className="px-1 text-12">{t('guest.projects')}</legend>
    {query.isError ? <Button size="xs" variant="secondary" onClick={() => void query.refetch()}>{t('guest.loadFailed')}</Button>
      : query.data?.map((project) => <label key={project.id} className="flex items-center gap-2 p-1 text-13">
        <input type="checkbox" checked={value.includes(project.id)}
          disabled={value.length >= 100 && !value.includes(project.id)}
          onChange={(event) => onChange(event.target.checked ? [...value, project.id] : value.filter((id) => id !== project.id))} />
        <span className="min-w-0 break-words">{project.title}</span>
      </label>)}
  </fieldset>;
}

function GuestProjectsDialog({ spaceId, member, onClose, onSaved }: {
  spaceId: string;
  member: SpaceMember;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const [selected, setSelected] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `/team/v1/spaces/${encodeURIComponent(spaceId)}/guests/${encodeURIComponent(member.user_id)}`;
  const grants = useQuery({
    queryKey: ['team', 'guest-grants', spaceId, member.user_id],
    enabled: member.role === 'guest',
    queryFn: () => teamApi.get<{ project_ids: string[] }>(url),
  }, teamQueryClient);
  const value = selected ?? grants.data?.project_ids ?? [];
  const save = async () => {
    setBusy(true);
    try {
      await teamApi.put(url, { project_ids: value });
      await grants.refetch();
      onSaved();
      onClose();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    } finally {
      setBusy(false);
    }
  };
  return <Modal open onOpenChange={(open) => !open && !busy && onClose()} title={t('guest.manageProjects')}
    description={member.role === 'guest' ? member.display_name : t('guest.demote', { name: member.display_name })}>
    <GuestProjectChoices spaceId={spaceId} value={value} onChange={setSelected} />
    <div className="flex justify-end gap-2">
      <Button variant="secondary" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
      <Button variant="cta" loading={busy}
        disabled={member.role === 'guest' ? !grants.data : !value.length} onClick={() => void save()}>{t('guest.save')}</Button>
    </div>
  </Modal>;
}

/** 有效期选项（小时，照 Multica expiryOptions）；空串 = 永不过期 */
const EXPIRY_HOURS = ['24', '168', '720', ''] as const;
type Expiry = (typeof EXPIRY_HOURS)[number];

/** 生成 / 重新生成分享链接的弹窗（照 Multica）：角色、有效期，底部取消 / 生成 */
function ShareLinkDialog({ spaceId, regenerate, open, onOpenChange, onDone }: {
  spaceId: string;
  regenerate: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const [role, setRole] = useState<'admin' | 'member'>('member');
  const [expiry, setExpiry] = useState<Expiry>('168');
  const [busy, setBusy] = useState(false);
  const roleOptions = useRoleOptions();

  const create = async () => {
    setBusy(true);
    try {
      await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/share-links`,
        { role, expires_in: expiry === '' ? null : Number(expiry) });
      toast.success(t('shareLinks.created'));
      onDone();
      onOpenChange(false);
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onOpenChange={(next) => !busy && onOpenChange(next)} width={400}
      title={t(regenerate ? 'shareLinks.regenerateTitle' : 'shareLinks.createTitle')}
      description={regenerate ? t('shareLinks.regenerateDesc') : undefined}>
      <div className="flex flex-col gap-1.5">
        <span className="text-12 text-[var(--text-secondary)]">{t('members.roleLabel')}</span>
        <SelectField ariaLabel={t('members.roleLabel')} className="w-full" value={role} onValueChange={(next) => { if (next !== 'guest') setRole(next); }} options={roleOptions} />
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-12 text-[var(--text-secondary)]">{t('shareLinks.expiryLabel')}</span>
        <SelectField ariaLabel={t('shareLinks.expiryLabel')} className="w-full" value={expiry} onValueChange={setExpiry}
          options={EXPIRY_HOURS.map((h) => ({ value: h, label: t(`shareLinks.expiry.${h || 'never'}`) }))} />
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
        <Button variant="cta" loading={busy} onClick={() => void create()}>{t('shareLinks.generate')}</Button>
      </div>
    </Modal>
  );
}

/** 「分享链接」页签：说明 + 现有链接一行（照 Multica ShareLinkRow）或空态 */
function ShareLinkPanel({ spaceId, link, onChanged }: { spaceId: string; link: ShareLink | undefined; onChanged: () => void }) {
  const { t, i18n } = useTranslation('teamSpaces');
  const [busy, setBusy] = useState(false);
  const revoke = async (id: string) => {
    setBusy(true);
    try {
      await teamApi.del(`/team/v1/spaces/${encodeURIComponent(spaceId)}/share-links/${encodeURIComponent(id)}`);
      toast.success(t('shareLinks.revoked'));
      onChanged();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    } finally {
      setBusy(false);
    }
  };
  const copy = (url: string) => navigator.clipboard.writeText(url).then(
    () => toast.success(t('shareLinks.copied')), () => toast.error(t('shareLinks.copyFailed')));

  return (
    <div className="flex flex-col gap-3">
      <p className="text-12 leading-5 text-[var(--text-secondary)]">{t('shareLinks.description')}</p>
      <div className={SETTINGS_CARD_CLASS}>
        {link ? (
          <div className="flex items-center gap-3 px-4 py-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-tertiary)]">
              <Link2 size={15} aria-hidden />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-13 font-medium">
                {[
                  t(`roles.${link.role}`),
                  t('shareLinks.uses', { count: link.use_count }),
                  link.expires_at
                    ? t('shareLinks.expires', { date: new Date(link.expires_at).toLocaleDateString(i18n.language) })
                    : t('shareLinks.neverExpires'),
                ].join(' · ')}
              </span>
              <span className="truncate font-mono text-12 text-[var(--text-tertiary)]" title={link.url}>{link.url}</span>
            </div>
            <Tip text={t('shareLinks.copy')}>
              <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('shareLinks.copy')} onClick={() => void copy(link.url)}>
                <Copy size={14} aria-hidden />
              </Button>
            </Tip>
            <Tip text={t('shareLinks.revoke')}>
              <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('shareLinks.revoke')} disabled={busy}
                onClick={() => void revoke(link.id)}>
                <Trash2 size={14} aria-hidden />
              </Button>
            </Tip>
          </div>
        ) : (
          <p className="px-4 py-6 text-center text-13 text-[var(--text-tertiary)]">{t('shareLinks.empty')}</p>
        )}
      </div>
    </div>
  );
}

function MemberRow({
  member,
  isSelf,
  canManage,
  isOwner,
  onChange,
}: {
  member: SpaceMember;
  isSelf: boolean;
  canManage: boolean;
  isOwner: boolean;
  onChange: (member: SpaceMember, role: SpaceRole | null) => void;
}) {
  const { t, i18n } = useTranslation('teamSpaces');
  // members-roles：涉及 owner 的提升、降级、移除只有 owner；自己的角色不在这里改（离开在「通用」）
  const editable = canManage && !isSelf && (member.role !== 'owner' || isOwner);
  const roles = ROLES.filter((r) => r === member.role || r !== 'owner' || isOwner);
  const RoleIcon = ROLE_ICON[member.role];
  return (
    <div role="row" className="flex items-center gap-3 px-4 py-3">
      <ActorAvatar type="member" id={member.user_id} name={member.display_name} avatar={member.avatar} size="lg" />
      {/* Kwork 的成员数据里没有邮箱，名字下面不放第二行 */}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate text-13 font-medium">{member.display_name}</span>
        {isSelf && (
          <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-12 font-normal text-[var(--text-secondary)]">
            {t('members.you')}
          </span>
        )}
      </div>
      <span className="hidden w-32 shrink-0 text-12 tabular-nums text-[var(--text-tertiary)] md:block">
        {member.created_at ? t('members.joined', { date: new Date(member.created_at).toLocaleDateString(i18n.language) }) : ''}
      </span>
      <span className="flex w-24 shrink-0 items-center gap-1.5 text-13">
        <RoleIcon size={14} strokeWidth={1.8} aria-hidden className="text-[var(--text-secondary)]" />
        {t(`roles.${member.role}`)}
      </span>
      <span className="flex size-7 shrink-0 items-center justify-center">
        {editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="xs" variant="secondary" tone="quiet" compact
                aria-label={t('members.actions', { name: member.display_name })}>
                <MoreHorizontal size={14} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel>{t('members.changeRole')}</DropdownMenuLabel>
              {roles.map((r) => {
                const Icon = ROLE_ICON[r];
                const current = r === member.role;
                return (
                  // 名字沿用「设为X」，当前角色只写角色名且点了不动作
                  <DropdownMenuItem key={r} className="items-start gap-2" aria-label={current ? t(`roles.${r}`) : t('members.setRole', { role: t(`roles.${r}`) })}
                    onSelect={() => (!current || r === 'guest') && onChange(member, r)}>
                    <Icon size={14} strokeWidth={1.8} aria-hidden className="mt-0.5 shrink-0" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span>{current && r === 'guest' ? t('guest.manageProjects') : t(`roles.${r}`)}</span>
                      <span className="text-12 font-normal text-[var(--text-tertiary)]">{t(`members.roleDesc.${r}`)}</span>
                    </span>
                    {current && <Check size={14} aria-hidden className="mt-0.5 shrink-0" />}
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => onChange(member, null)}>
                {t('members.remove')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </span>
    </div>
  );
}

type View = 'members' | 'links';

export function MembersSettings() {
  const { t } = useTranslation('teamSpaces');
  const { confirm } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const { space, members, myId, refresh } = useSpace(spaceId);
  const [query, setQuery] = useState('');
  const [view, setView] = useState<View>('members');
  const [adding, setAdding] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [guestMember, setGuestMember] = useState<SpaceMember | null>(null);
  const canManage = space?.role === 'owner' || space?.role === 'admin';
  const links = shareLinkListOptions(spaceId);
  const link = useQuery({ ...links, enabled: canManage }, teamQueryClient).data?.[0];
  if (!space) return null;

  const isOwner = space.role === 'owner';
  const active: View = canManage ? view : 'members';
  const refreshLinks = () => void teamQueryClient.invalidateQueries({ queryKey: links.queryKey });
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/members`;
  // 照 Multica 名册搜索：名字或用户名包含即可（Kwork 没有邮箱）
  const needle = query.trim().toLocaleLowerCase();
  const visible = needle
    ? members.filter((m) => m.display_name.toLocaleLowerCase().includes(needle) || matchesPinyin(m.display_name, needle) || m.username.toLocaleLowerCase().includes(needle))
    : members;
  const tabs: { value: View; label: string; count: number }[] = [
    { value: 'members', label: t('members.tab'), count: members.length },
    ...(canManage ? [{ value: 'links' as const, label: t('shareLinks.title'), count: link ? 1 : 0 }] : []),
  ];

  /** role 为 null 表示移除。 */
  const change = async (member: SpaceMember, role: SpaceRole | null) => {
    if (role === 'guest') {
      setGuestMember(member);
      return;
    }
    if (role === null) {
      const ok = await confirm({
        title: t('members.removeConfirmTitle', { name: member.display_name }),
        description: t('members.removeConfirmDesc', { name: member.display_name }),
        confirmText: t('members.remove'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
    }
    try {
      const url = `${base}/${encodeURIComponent(member.user_id)}`;
      if (role === null) await teamApi.del(url);
      else await teamApi.patch(url, { role });
      toast.success(role === null ? t('members.removed') : t('members.roleUpdated'));
      refresh();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    }
  };

  return (
    <SettingsTab
      actions={canManage && (
        // 设置搜索「添加成员」跳到这里时闪这个按钮
        <Button size="sm" variant="secondary" data-settings-anchor="add" onClick={() => setAdding(true)}>
          <Plus size={14} aria-hidden />
          {t('members.addTitle')}
        </Button>
      )}
    >
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="tablist" aria-label={t('members.tab')} className="flex items-center gap-1">
            {tabs.map((tab) => (
              <button key={tab.value} type="button" role="tab" aria-selected={active === tab.value}
                onClick={() => setView(tab.value)}
                className={cn('h-7 rounded-md px-3 text-13 font-medium transition-colors',
                  active === tab.value ? 'bg-[var(--surface-chip)]' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]')}>
                {tab.label} <span className="ml-0.5 tabular-nums text-[var(--text-tertiary)]">{tab.count}</span>
              </button>
            ))}
          </div>
          {active === 'members' ? (
            <div className="relative w-full sm:w-56">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
              <Input className="w-full" inputClassName="pl-8" value={query} onChange={setQuery}
                placeholder={t('members.filterPlaceholder')} ariaLabel={t('members.filterPlaceholder')} />
            </div>
          ) : (
            <Button size="sm" variant="secondary" onClick={() => setGenerating(true)}>
              {link ? t('shareLinks.regenerate') : t('shareLinks.create')}
            </Button>
          )}
        </div>
        {active === 'members' ? (
          <div role="tabpanel" className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
            {visible.map((m) => (
              <MemberRow key={m.user_id} member={m} isSelf={m.user_id === myId} canManage={canManage}
                isOwner={isOwner} onChange={(member, role) => void change(member, role)} />
            ))}
            {visible.length === 0 && <p className="px-4 py-6 text-center text-13 text-[var(--text-tertiary)]">{t('members.noMatches')}</p>}
          </div>
        ) : (
          <div role="tabpanel">
            <ShareLinkPanel spaceId={spaceId} link={link} onChanged={refreshLinks} />
          </div>
        )}
      </section>
      {canManage && guestMember && <GuestProjectsDialog spaceId={spaceId} member={guestMember}
        onClose={() => setGuestMember(null)} onSaved={refresh} />}
      {canManage && (
        <>
          <AddMemberDialog spaceId={spaceId} open={adding} onOpenChange={setAdding} onAdded={refresh} />
          <ShareLinkDialog spaceId={spaceId} regenerate={!!link} open={generating} onOpenChange={setGenerating} onDone={refreshLinks} />
        </>
      )}
    </SettingsTab>
  );
}
