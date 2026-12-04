/**
 * Kwork 里所有头像的唯一画法（Solo 和 Team 一起：账号本人、成员、技能作者、数字员工、小队、系统、团队空间）。
 *
 * - 一律圆角方形（唯一例外是左下角账号卡，仍是圆形），圆角取边长的 22%，所以 16px 和 56px 是同一个形。这和 Multica「一律圆形」不同（ADR-0024）：
 *   头像库的图人物偏左、按方形构图，套圆框会裁掉头发、右侧留空；人和 AI 靠画风和名字区分，不靠形状。
 * - 尺寸只有 6 档（照 Multica 的语义档位），调用点写档位不写像素。
 * - 兜底：数字员工按名字取头像库里的一张；人取名字首字，没有名字（未登录）是人形图标；
 *   小队、团队空间显示存的表情 / 文字。小队的成员拼图由团队侧提供，无成员时显示人群图标；空间兜底是名称首字，系统是齿轮。
 * - 头像不画描边、不垫底色（只有首字 / 图标兜底时有底色）：用户的图背景什么颜色都有，任何写死颜色的边或底
 *   换个底色（悬停行、选中行、弹层）就成了一圈框。要和别的东西分开时挖透明缝（`AvatarStack`）。
 * - 盒子和头像一样大：头像按 align-middle 排，不在文字基线下面多留几像素；包着头像的按钮用 inline-flex，
 *   不然按钮比头像高一截，悬停遮罩、焦点框会多出一条。
 */
import { Cog, User, Users } from 'lucide-react';
import { useEffect, useState } from 'react';

import { cn } from '@/lib/utils';

import { fallbackPreset, presetOf } from './library';

export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl';
export type AvatarKind = 'member' | 'employee' | 'squad' | 'system' | 'space';

/** xs 行内芯片 · sm 列表行 / 切换器 · md 消息 / 侧栏账号 · lg 卡片 · xl 页面标题 / 设置项 · 2xl 资料卡 / 详情主头像 / 编辑入口 */
export const AVATAR_SIZE_PX: Record<AvatarSize, number> = { xs: 16, sm: 20, md: 24, lg: 32, xl: 40, '2xl': 56 };

export function avatarRadius(px: number): string {
  return `${Math.round(px * 0.22)}px`;
}

const IMAGE_RE = /^(data:image\/|https?:\/\/)/;

function uploadedImage(avatar: string | null | undefined): string | undefined {
  return avatar && IMAGE_RE.test(avatar) ? avatar : undefined;
}

/** 这个头像实际显示的图片地址；首字 / 图标兜底时为 undefined（看大图只对有图的开放） */
export function avatarImage(kind: AvatarKind, avatar: string | null | undefined, name: string): string | undefined {
  return uploadedImage(avatar) ?? (kind === 'employee' ? (presetOf(avatar) ?? fallbackPreset(name)).url : undefined);
}

/** 按像素画的头像面，给预览、看大图和头像拼图用；页面上的单个头像用 {@link Avatar} 的档位 */
export function AvatarFace({
  kind,
  name,
  avatar,
  px,
  round,
  className,
}: {
  kind: AvatarKind;
  name: string;
  avatar?: string | null;
  px: number;
  /** 画成圆形（只有左下角账号卡用） */
  round?: boolean;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [avatar]);
  const uploaded = broken ? undefined : uploadedImage(avatar);
  // 没有上传的图（或加载失败）的数字员工：存的预设，库里没有就按名字取一张
  const preset = kind === 'employee' && !uploaded ? (presetOf(avatar) ?? fallbackPreset(name)) : undefined;
  const shown = uploaded ?? preset?.url;
  // 小队、空间存的表情 / 文字
  const text = (kind === 'squad' || kind === 'space') && avatar && !IMAGE_RE.test(avatar) ? avatar : '';
  const radius = round ? '9999px' : avatarRadius(px);
  const icon = Math.round(px * 0.55);
  return (
    <span
      aria-hidden
      data-avatar={kind}
      data-avatar-preset={preset?.key}
      className={cn('relative inline-flex shrink-0 align-middle', className)}
      style={{ width: px, height: px, borderRadius: radius }}
    >
      <span
        className={cn(
          'flex size-full items-center justify-center overflow-hidden font-medium text-[var(--text-secondary)]',
          !shown && 'bg-[var(--surface-chip)]',
        )}
        style={{
          borderRadius: radius,
          fontSize: Math.max(Math.min(10, Math.floor(px * 0.7)), Math.round(px * (text ? 0.55 : 0.45))),
        }}
      >
        {shown ? (
          <img src={shown} alt="" referrerPolicy="no-referrer" className="size-full object-cover" onError={() => setBroken(true)} />
        ) : text ? (
          text
        ) : kind === 'squad' ? (
          <Users size={icon} strokeWidth={1.75} />
        ) : kind === 'system' ? (
          <Cog size={icon} strokeWidth={1.8} />
        ) : name ? (
          [...name][0].toUpperCase()
        ) : (
          <User size={icon} strokeWidth={1.75} />
        )}
      </span>
    </span>
  );
}

export function Avatar({
  kind,
  name,
  avatar,
  size = 'sm',
  round,
  className,
}: {
  kind: AvatarKind;
  name: string;
  avatar?: string | null;
  size?: AvatarSize;
  /** 画成圆形（只有左下角账号卡用） */
  round?: boolean;
  className?: string;
}) {
  return <AvatarFace kind={kind} name={name} avatar={avatar} px={AVATAR_SIZE_PX[size]} round={round} className={className} />;
}
