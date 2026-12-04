/**
 * 详情页的主头像：有图（上传的或头像库的）时点一下看 256px 大图，首字 / 图标兜底不放大。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';

import { Avatar, AVATAR_SIZE_PX, AvatarFace, avatarImage, avatarRadius, type AvatarKind, type AvatarSize } from './Avatar';

const ZOOM_PX = 256;

export function ZoomableAvatar({
  kind,
  name,
  avatar,
  size = '2xl',
}: {
  kind: AvatarKind;
  name: string;
  avatar?: string | null;
  size?: AvatarSize;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!avatarImage(kind, avatar, name)) return <Avatar kind={kind} name={name} avatar={avatar} size={size} />;
  return (
    <>
      <button
        type="button"
        aria-label={t('avatar.view')}
        onClick={() => setOpen(true)}
        className="inline-flex shrink-0 cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-[var(--text-primary)]"
        style={{ borderRadius: avatarRadius(AVATAR_SIZE_PX[size]) }}
      >
        <Avatar kind={kind} name={name} avatar={avatar} size={size} />
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
          <Dialog.Content
            data-avatar-zoom
            className="fixed inset-0 z-[10000] m-auto size-fit outline-none"
            style={WINDOW_NO_DRAG_STYLE}
            aria-describedby={undefined}
            onClick={() => setOpen(false)}
          >
            <Dialog.Title className="sr-only">{name}</Dialog.Title>
            <AvatarFace kind={kind} name={name} avatar={avatar} px={ZOOM_PX} />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
