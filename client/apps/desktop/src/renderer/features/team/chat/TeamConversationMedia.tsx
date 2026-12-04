import { parseTeamProcessMediaUrl } from '@cindy/maker-shared/tool-process-media';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import type { TeamConversationFileResult } from '../../../../shared/teamConversation';
import { AttachmentImage, attachmentRef } from '../comments/attachmentImage';

const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i;
const RASTER_MIME = /^image\/(?:png|jpeg|gif|webp|avif)$/;
const MAX_TEXT_BYTES = 1024 * 1024;

/** Team media reads only its chat bridge; text is always inert source. */
export function TeamConversationMedia({ chatId, url, kind: _kind = 'image', onClose }: {
  chatId: string;
  url: string;
  kind?: string;
  onClose?: () => void;
}) {
  const { t } = useTranslation('team');
  const [loaded, setLoaded] = useState<{ chatId: string; url: string; file: TeamConversationFileResult } | null>(null);
  const [failure, setFailure] = useState<{ chatId: string; url: string } | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    setLoaded(null); setFailure(null); setOpen(false);
    const show = (file: TeamConversationFileResult) => {
      if (!active) return;
      const valid = file.kind === 'text'
        ? file.mimeType === 'text/plain' && typeof file.text === 'string' && typeof file.fileName === 'string'
          && file.byteLength >= 0 && file.byteLength <= MAX_TEXT_BYTES && new TextEncoder().encode(file.text).byteLength <= MAX_TEXT_BYTES
        : (file.kind === undefined || file.kind === 'image') && RASTER_MIME.test(file.mimeType) && RASTER_DATA_URL.test(file.dataUrl);
      if (valid) setLoaded({ chatId, url, file });
      else setFailure({ chatId, url });
    };
    if (RASTER_DATA_URL.test(url)) {
      show({ dataUrl: url, mimeType: url.slice(5, url.indexOf(';')).toLowerCase(), byteLength: 0 });
    } else if (!url.startsWith('attachment://')) {
      const ref = parseTeamProcessMediaUrl(url);
      if ((url.startsWith('team-media:') && !ref) || (ref && ref.chatId !== chatId) || (!ref && /^[a-z][a-z\d+.-]*:/i.test(url))) {
        setFailure({ chatId, url });
      } else {
        void window.electronAPI.team.readConversationFile({ chatId, path: ref?.path ?? url }).then(show).catch(() => {
          // Errors may contain remote paths or media tickets. Show only a local message.
          if (active) setFailure({ chatId, url });
        });
      }
    }
    return () => { active = false; };
  }, [chatId, url]);
  const close = () => { setOpen(false); onClose?.(); };
  if (url.startsWith('attachment://')) return <AttachmentImage src={attachmentRef(url.slice('attachment://'.length))} alt="" />;
  if (failure?.chatId === chatId && failure.url === url) return <div className="text-13 text-[var(--text-tertiary)]">
    <p>{t('state.error')}</p>
    {onClose && <button type="button" onClick={close}>{t('chat.lightbox.close', { ns: 'common' })}</button>}
  </div>;
  const file = loaded?.chatId === chatId && loaded.url === url ? loaded.file : null;
  if (!file) return <span className="text-13 text-[var(--text-tertiary)]">{t('state.loading')}</span>;
  if (file.kind === 'text') return <>
    {!onClose && <button type="button" className="self-start text-13 text-[var(--text-secondary)]" onClick={() => setOpen(true)}>{file.fileName}</button>}
    {(open || onClose) && <ToolPayloadLightbox payload={{ kind: 'text', title: file.fileName, text: file.text }} allowRevealFile={false} onClose={close} />}
  </>;
  return <>
    {!onClose && <button type="button" className="self-start" aria-label={t('image.view', { ns: 'teamIssues' })} onClick={() => setOpen(true)}><img src={file.dataUrl} alt="" className="max-h-96 max-w-full rounded-lg" /></button>}
    {(open || onClose) && <ImageLightbox src={file.dataUrl} onClose={close} />}
  </>;
}
