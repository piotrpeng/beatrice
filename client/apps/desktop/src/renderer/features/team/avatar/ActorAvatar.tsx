/**
 * 任务、评论、收件箱、列表里出现的「谁」：成员 / 数字员工 / 小队 / 系统。画法交给 {@link Avatar}。
 *
 * 名字和头像按 `id` 从团队空间字典（{@link useIssueCatalog}）取，接口里带的 `name` / `avatar` 只在字典里查不到
 * （已删除、已移出空间）时兜底：字典随实时事件刷新，换头像、改名后所有页面一起变；接口快照不一定跟着刷。
 * 团队页面里画成员 / 数字员工 / 小队一律走这里（{@link ActorFace} 只画不带链接），不直接用 `<Avatar>`，
 * 契约测试 `actorAvatarContract.test.ts` 会拦。
 *
 * {@link ActorAvatar} 照 Multica 点头像进详情（在按钮、菜单项里时让给
 * 外层控件），`hoverCard` 再加悬停资料卡。
 */
import { Users } from 'lucide-react';

import { Avatar, AVATAR_SIZE_PX, type AvatarKind, type AvatarSize } from '@/components/avatar/Avatar';
import { AvatarCollage } from '@/components/avatar/AvatarCollage';

import { useIssueCatalog } from '../issues/catalog';
import { EmployeeHoverCard, EmployeeLink, MemberHoverCard, MemberLink } from '../members/MemberBits';
import type { SquadMember } from '../squads/squadData';

export interface ActorFaceProps {
  /** `member` / `employee` / `squad` / `system`；空 = 系统 */
  type: string | null | undefined;
  /** 成员 user_id / 数字员工 id / 小队 id；系统、拿不到 id 的历史记录传 null */
  id: string | null | undefined;
  /** 字典里查不到时兜底的名字 */
  name?: string | null;
  /** 字典里查不到时兜底的头像 */
  avatar?: string | null;
  size?: AvatarSize;
  className?: string;
}

function kindOf(type: string | null | undefined): AvatarKind {
  return type === 'employee' ? 'employee' : type === 'squad' ? 'squad' : type === 'member' ? 'member' : 'system';
}

/** 按 id 解析出的名字和头像（字典优先，查不到用传入的兜底） */
export function useActorFace(type: string | null | undefined, id: string | null | undefined, name?: string | null, avatar?: string | null) {
  const catalog = useIssueCatalog();
  const kind = kindOf(type);
  if (kind === 'system') return { kind, name: name ?? '', avatar: avatar ?? '' };
  const resolvedAvatar = catalog.actorAvatar(kind, id) ?? avatar ?? '';
  return {
    kind,
    name: catalog.actorName(kind, id) || name || '',
    avatar: resolvedAvatar,
    members: kind === 'squad' && !resolvedAvatar && id ? catalog.squadMemberPreview(id) : undefined,
  };
}

export function SquadMemberCollage({ members, px, className }: {
  members: readonly Pick<SquadMember, 'member_type' | 'member_id' | 'name'>[];
  px: number;
  className?: string;
}) {
  const catalog = useIssueCatalog();
  const faces = members.map(({ member_type: kind, member_id: id, name }) => ({
    key: `${kind}:${id}`,
    kind,
    name: catalog.actorName(kind, id) || name,
    avatar: catalog.actorAvatar(kind, id),
  }));
  return <AvatarCollage faces={faces} px={px} singleIcon={Users} className={className} />;
}

/** 只画头像，不带链接、不带资料卡（菜单选项、输入框里的员工 pill、外层自己包了链接的地方） */
export function ActorFace({ type, id, name, avatar, size = 'xs', className }: ActorFaceProps) {
  const face = useActorFace(type, id, name, avatar);
  if (face.members?.length) {
    return <SquadMemberCollage members={face.members} px={AVATAR_SIZE_PX[size]} className={className} />;
  }
  return <Avatar kind={face.kind} name={face.name} avatar={face.avatar} size={size} className={className} />;
}

export function ActorAvatar({ hoverCard, ...props }: ActorFaceProps & {
  /** 成员 / 数字员工头像悬停弹资料卡（照 Multica enableHoverCard：评论作者、负责人、列表行、收件箱） */
  hoverCard?: boolean;
}) {
  const face = <ActorFace size="xs" {...props} />;
  const { type, id } = props;
  if (type === 'employee' && id) {
    const linked = <EmployeeLink employeeId={id}>{face}</EmployeeLink>;
    return hoverCard ? <EmployeeHoverCard employeeId={id}>{linked}</EmployeeHoverCard> : linked;
  }
  if (type !== 'member' || !id) return face;
  const linked = <MemberLink userId={id}>{face}</MemberLink>;
  return hoverCard ? <MemberHoverCard userId={id} avatarTrigger>{linked}</MemberHoverCard> : linked;
}
