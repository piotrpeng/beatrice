import type { LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

import { AVATAR_SIZE_PX, AvatarFace, avatarRadius } from './Avatar';
import { avatarCutoutMask } from './avatarMask';

export interface CollageFace {
  key: string;
  kind: 'employee' | 'member';
  name: string;
  avatar?: string | null;
}

/** 一张主头像和最多两张成员头像，占用一个头像的位置。 */
export function AvatarCollage({
  faces,
  px,
  singleIcon: SingleIcon,
  className,
}: {
  faces: readonly CollageFace[];
  px: number;
  singleIcon: LucideIcon;
  className?: string;
}) {
  const [primary, ...members] = faces.slice(0, px <= AVATAR_SIZE_PX.sm ? 2 : 3);
  if (!primary) return null;

  const single = members.length === 0;
  const stacked = members.length === 2;
  const gap = Math.max(1, Math.round(px / 32));
  const small = Math.round(px * (stacked ? 0.36 : single ? 0.42 : 0.53));
  const large = stacked ? px - small - gap : Math.round(px * (single ? 0.82 : 0.72));
  const right = px - small;
  const stackTop = Math.round((px - 2 * small - gap) / 2);
  const maskImage = stacked ? undefined : avatarCutoutMask(large, { left: right, top: right, size: small, gap });

  return (
    <span
      aria-hidden
      data-avatar-collage
      className={cn('relative inline-flex shrink-0 align-middle', className)}
      style={{ width: px, height: px }}
    >
      <span
        className="absolute left-0 inline-flex [mask-repeat:no-repeat]"
        style={{ top: stacked ? Math.round((px - large) / 2) : 0, maskImage }}
      >
        <AvatarFace kind={primary.kind} name={primary.name} avatar={primary.avatar} px={large} />
      </span>
      {members.map((member, i) => (
        <span
          key={member.key}
          className="absolute right-0 inline-flex"
          style={{ top: stacked ? stackTop + i * (small + gap) : right }}
        >
          <AvatarFace kind={member.kind} name={member.name} avatar={member.avatar} px={small} />
        </span>
      ))}
      {single && (
        <span
          className="absolute bottom-0 right-0 flex items-center justify-center bg-[var(--surface-chip)] text-[var(--text-secondary)]"
          style={{ width: small, height: small, borderRadius: avatarRadius(small) }}
        >
          <SingleIcon size={Math.round(small * 0.68)} strokeWidth={1.75} />
        </span>
      )}
    </span>
  );
}
