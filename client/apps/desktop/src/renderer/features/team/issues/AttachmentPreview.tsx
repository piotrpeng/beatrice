/**
 * 附件应用内预览（照 Multica attachment-preview-modal + utils/preview）：点附件卡片 / 产物打开；项目文件页也用它（file.url）。
 *
 * - 图片：Solo 同一个看图层（ImageLightbox，可缩放）
 * - PDF：pdf.js（Solo 文件预览的 PdfPreview）。Multica 用 Chromium 自带的 PDF 查看器（iframe 指向文件地址），
 *   主窗口 CSP 的 frame-src / object-src 不放行 blob:，这里不开这个口子（ADR-0025）
 * - HTML：隔离页（preview HtmlFrame），右上角切「源码」
 * - Markdown：按团队空间的 Markdown 渲染；其余文本 / 代码：Solo 共用的只读文件正文
 * - CSV / TSV：表格（点表头排序）；JSON：可折叠的树；右上角「原文」切回文本（照 Multica table / structured 两类）
 * - 视频、音频：自带播放控件
 * - 其他类型、太大、读不到：一句说明 +「用系统程序打开」（原来的点开行为，右上角始终有这个按钮）
 * - 右上角「下载」弹另存为（图片用看图层自带的另存为）；有 `sequence` 时（任务页 / 对话里的一串附件）左右翻上一个 / 下一个
 */
import { useAttachmentDownload } from './useAttachmentDownload';
import { ChevronLeft, ChevronRight, Code2, Copy, Download, Ellipsis, ExternalLink, FileText, RotateCw } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { detectByMagicBytes } from '@/lib/fileTypeInference';
import { toast } from '@/lib/toast';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { TeamTip } from '../components/TeamTip';
import { TeamMarkdown } from './mentions';
import { HtmlFrame, PreviewDialog, ReloadButton } from './preview';
import { externalImageUrl } from './markdownMedia';
import { PREVIEW_MAX_BYTES, previewKind, structuredKind, TEXT_PREVIEW_MAX_BYTES, type PreviewFile, type PreviewKind } from './previewKind';
import { CsvTable, JsonTree } from './StructuredViews';

export { previewKind, PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_BYTES };
export type { PreviewFile, PreviewKind } from './previewKind';

// pdf.js 只在打开 PDF 时才加载（模块顶层就要 DOMMatrix，也不该拖进每个用到附件卡片的页面）
const PdfPreview = lazy(() => import('@/features/cc-agent/workdir-browse/PdfPreview').then((m) => ({ default: m.PdfPreview })));

const FileBodyView = lazy(() => import('@/features/cc-agent/workdir-browse/FileBodyView').then((m) => ({ default: m.FileBodyView })));

const TEXT_KINDS = new Set<PreviewKind>(['html', 'markdown', 'text']);
const BUTTON = 'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';
const TOOL_LABEL = 'hidden min-[760px]:inline';
const WIDE_TOOL = 'hidden min-[760px]:flex';

/** 一串附件里的位置；到头 / 到尾的方向给 undefined（禁用，不绕回，照 Multica） */
export interface PreviewSequence {
  index: number;
  total: number;
  onPrev?: () => void;
  onNext?: () => void;
}

const NAV_BUTTON = 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-30 disabled:hover:bg-transparent';

function SequenceNav({ sequence, floating }: { sequence: PreviewSequence; floating?: boolean }) {
  const { t } = useTranslation('teamIssues');
  const prev = (
    <TeamTip text={t('attachment.previous')}>
      <button type="button" aria-label={t('attachment.previous')} disabled={!sequence.onPrev} className={floating ? FLOAT_BUTTON : NAV_BUTTON} onClick={sequence.onPrev}>
        <ChevronLeft className="h-4 w-4" />
      </button>
    </TeamTip>
  );
  const next = (
    <TeamTip text={t('attachment.next')}>
      <button type="button" aria-label={t('attachment.next')} disabled={!sequence.onNext} className={floating ? FLOAT_BUTTON : NAV_BUTTON} onClick={sequence.onNext}>
        <ChevronRight className="h-4 w-4" />
      </button>
    </TeamTip>
  );
  const position = (
    <span className={floating ? 'rounded-full bg-black/60 px-3 py-1 text-xs text-white' : 'hidden shrink-0 px-1 text-xs tabular-nums text-[var(--text-tertiary)] min-[460px]:inline'} data-preview-position>
      {t('attachment.position', { index: sequence.index + 1, total: sequence.total })}
    </span>
  );
  if (!floating)
    return (
      <>
        {prev}
        {position}
        {next}
      </>
    );
  // 图片走看图层（整屏黑底），上一个 / 下一个浮在它上面
  return createPortal(
    <>
      <div className="pointer-events-none fixed inset-x-0 top-1/2 z-[10001] flex -translate-y-1/2 justify-between px-4">
        <span className="pointer-events-auto">{prev}</span>
        <span className="pointer-events-auto">{next}</span>
      </div>
      <div className="pointer-events-none fixed bottom-6 left-1/2 z-[10001] -translate-x-1/2">{position}</div>
    </>,
    document.body,
  );
}
const FLOAT_BUTTON = 'flex h-11 w-11 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80 disabled:hidden';

/** ←/→ 翻页（输入框里、已被别处处理的按键不接） */
function useSequenceKeys(sequence: PreviewSequence | undefined) {
  const prev = sequence?.onPrev;
  const next = sequence?.onNext;
  const on = Boolean(sequence);
  useEffect(() => {
    if (!on) return;
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      if (e.key === 'ArrowLeft' && prev) prev();
      else if (e.key === 'ArrowRight' && next) next();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [on, prev, next]);
}

const readFile = (file: PreviewFile, signal?: AbortSignal) =>
  file.url ? teamApi.readProjectFile(file.url, signal) : teamApi.readBlob(file.blob_id, signal);

type Loaded = { state: 'loading' } | { state: 'ready'; bytes: Uint8Array } | { state: 'error'; reason: string };

type PreviewProps = {
  file: PreviewFile;
  onClose: () => void;
  sequence?: PreviewSequence;
  portalContainer?: HTMLElement;
};

export function AttachmentPreview(props: PreviewProps) {
  const { file } = props;
  return <PreviewContent key={file.url ?? file.external_image_url ?? file.blob_id} {...props} />;
}

function PreviewContent({ file, onClose, sequence, portalContainer }: PreviewProps) {
  const { t } = useTranslation('teamIssues');
  const projects = useTranslation('teamProjects').t;
  const declaredKind = previewKind(file.filename, file.content_type);
  const sniffText = Boolean(file.url && !declaredKind);
  const limit = sniffText || (declaredKind && TEXT_KINDS.has(declaredKind)) ? TEXT_PREVIEW_MAX_BYTES : PREVIEW_MAX_BYTES;
  const tooLarge = file.size_bytes > limit;
  const remoteImage = file.external_image_url ? externalImageUrl(file.external_image_url) : null;
  // PDF 由 PdfPreview 自己读字节
  const fetchHere = (sniffText || (declaredKind !== null && declaredKind !== 'pdf')) && !tooLarge && !file.external_image_url;
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const { downloading, download: save } = useAttachmentDownload(file.url ? `url:${file.url}` : `blob:${file.blob_id}`);
  const [source, setSource] = useState(false);
  const [reloads, setReloads] = useState(0);
  const structured = structuredKind(file.filename, file.content_type);
  useSequenceKeys(sequence);

  useEffect(() => {
    if (!fetchHere) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoaded({ state: 'loading' });
    readFile(file, signal).then(
      (bytes) => {
        if (signal.aborted) return;
        setLoaded(bytes.byteLength > limit ? { state: 'error', reason: 'previewTooLarge' } : { state: 'ready', bytes });
      },
      (error) => {
        if (signal.aborted) return;
        const { status, code } = decodeTeamError(error);
        let reason = 'previewFailed';
        if (status === 413) reason = 'previewTooLarge';
        else if (file.url && status === 403) reason = 'previewAccessDenied';
        else if (file.url && status === 404) reason = 'previewFileUnavailable';
        else if (file.url && (code === 'network' || code === 'timeout' || code === 'team_project_ssh_connect_failed')) reason = 'previewConnectionFailed';
        if (file.url && (code === 'team_project_ssh_host_key_changed' || code === 'team_project_ssh_no_login')) {
          reason = code;
        }
        setLoaded({ state: 'error', reason });
      },
    );
    return () => controller.abort();
  }, [file.blob_id, file.url, fetchHere, limit]);

  const bytes = loaded.state === 'ready' ? loaded.bytes : null;
  const text = useMemo(() => {
    if (!bytes) return null;
    if (declaredKind && TEXT_KINDS.has(declaredKind)) return new TextDecoder().decode(bytes);
    if (!sniffText || bytes.includes(0) || detectByMagicBytes(bytes)) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }, [bytes, declaredKind, sniffText]);
  const kind = declaredKind ?? (text !== null ? 'text' : null);
  const mediaUrl = useMemo(
    () => (bytes && (kind === 'image' || kind === 'video' || kind === 'audio') ? URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: file.content_type || undefined })) : null),
    [bytes, kind, file.content_type],
  );
  useEffect(() => () => {
    if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  }, [mediaUrl]);

  const openExternal = () =>
    void (file.url ? teamApi.openProjectFile(file.url, file.filename) : teamApi.openBlob(file.blob_id, file.filename)).catch((e) => toast.error(decodeTeamError(e).message));
  const reload = () => setReloads((n) => n + 1);
  const copyContents = () => {
    if (text === null) return;
    void navigator.clipboard.writeText(text).then(
      () => toast.success(t('attachment.contentsCopied')),
      (error) => toast.error(decodeTeamError(error).message),
    );
  };
  const external = (
    <button type="button" className={BUTTON} onClick={openExternal}>
      <ExternalLink className="h-3.5 w-3.5" />
      {t('attachment.openExternal')}
    </button>
  );

  const download = (
    <button
      type="button"
      className={BUTTON}
      disabled={downloading}
      aria-label={t(downloading ? 'attachment.downloading' : 'attachment.download')}
      title={t(downloading ? 'attachment.downloading' : 'attachment.download')}
      onClick={() => void save(() => file.url ? teamApi.saveProjectFile(file.url, file.filename) : teamApi.saveBlob(file.blob_id, file.filename))}
    >
      <Download className="h-3.5 w-3.5" />
      <span className={TOOL_LABEL}>{t(downloading ? 'attachment.downloading' : 'attachment.download')}</span>
    </button>
  );

  const image = remoteImage ?? mediaUrl;
  if (kind === 'image' && image)
    return (
      <>
        <ImageLightbox src={image} onClose={onClose} browserImage={Boolean(remoteImage)} portalContainer={portalContainer} />
        {sequence && <SequenceNav sequence={sequence} floating />}
      </>
    );

  const notice = (message: string) => (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center" data-preview-fallback>
      <FileText className="h-8 w-8 text-[var(--text-tertiary)]" />
      <p className="text-sm text-[var(--text-secondary)]">{message}</p>
      {external}
    </div>
  );

  let body: ReactNode;
  if (!declaredKind && !sniffText) body = notice(t('attachment.previewUnsupported'));
  else if (tooLarge) body = notice(t('attachment.previewTooLarge'));
  else if (loaded.state === 'error') {
    body = notice(loaded.reason.startsWith('team_project_')
      ? projects(`files.error.${loaded.reason}`)
      : t(`attachment.${loaded.reason}`));
  } else if (!kind && bytes) body = notice(t('attachment.previewUnsupported'));
  else if (kind === 'pdf')
    body = (
      <Suspense fallback={null}>
        <PdfPreview
          workdir=""
          relPath={file.url ?? file.blob_id}
          size={file.size_bytes}
          mtimeMs={0}
          readBytes={() => readFile(file)}
          fallback={notice(t('attachment.previewFailed'))}
        />
      </Suspense>
    );
  else if (!bytes)
    body = (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[var(--text-secondary)]">
        <Spinner size={16} />
        {t('attachment.previewLoading')}
      </div>
    );
  else if (kind === 'html' && !source) body = <HtmlFrame key={reloads} html={text ?? ''} title={file.filename} fit />;
  else if (structured && text !== null && !source) body = structured === 'json' ? <JsonTree text={text} /> : <CsvTable text={text} delimiter={structured === 'tsv' ? '\t' : ','} />;
  else if (kind === 'markdown')
    body = (
      <div className="mx-auto max-w-3xl px-10 py-8">
        <TeamMarkdown content={text ?? ''} />
      </div>
    );
  else if (kind === 'video') body = <video src={mediaUrl ?? undefined} controls className="h-full w-full bg-black object-contain" />;
  else if (kind === 'audio')
    body = (
      <div className="flex h-full items-center justify-center p-8">
        <audio src={mediaUrl ?? undefined} controls className="w-full max-w-xl" />
      </div>
    );
  else if (kind === 'text' && !structured && text !== null) body = (
    <Suspense fallback={<Spinner size={16} />}>
      <div className="h-full" data-preview-text>
        <FileBodyView
          workdir={file.url ?? file.blob_id}
          relPath={file.filename}
          allowEdit={false}
          enableProjectActions={false}
          content={{ kind: 'text', content: text, relPath: file.filename, size: bytes.byteLength, mtimeMs: 0, truncated: false }}
        />
      </div>
    </Suspense>
  );
  else
    body = (
      <pre className="min-h-full whitespace-pre-wrap break-words px-5 py-4 font-mono text-[length:var(--app-code-font-size)] leading-[1.5]" data-preview-text>
        {text}
      </pre>
    );

  const canShowSource = kind === 'html' && bytes !== null;
  const canShowRaw = structured !== null && bytes !== null;
  const copyVisible = text !== null && (kind !== 'html' || source);
  return (
    <PreviewDialog
      title={file.filename}
      onClose={onClose}
      portalContainer={portalContainer}
      actions={
        <>
          {sequence && <SequenceNav sequence={sequence} />}
          {canShowSource && (
            <ReloadButton className={cn(BUTTON, WIDE_TOOL)} disabled={source} onReload={reload} />
          )}
          {canShowSource && (
            <button type="button" className={cn(BUTTON, source && 'bg-[var(--surface-hover)] text-[var(--text-primary)]')}
              aria-label={t('htmlBlock.source')} title={t('htmlBlock.source')}
              aria-pressed={source} onClick={() => setSource((v) => !v)}>
              <Code2 className="h-3.5 w-3.5" />
              <span className={TOOL_LABEL}>{t('htmlBlock.source')}</span>
            </button>
          )}
          {canShowRaw && (
            <button type="button" className={cn(BUTTON, WIDE_TOOL, source && 'bg-[var(--surface-hover)] text-[var(--text-primary)]')} aria-pressed={source} onClick={() => setSource((v) => !v)}>
              {t('attachment.viewRaw')}
            </button>
          )}
          {(copyVisible || canShowSource) && (
            <button type="button" className={cn(BUTTON, !copyVisible && 'invisible')} disabled={!copyVisible}
              aria-label={t('attachment.copyContents')} title={t('attachment.copyContents')} onClick={copyContents}>
              <Copy className="h-3.5 w-3.5" />
              <span className={TOOL_LABEL}>{t('attachment.copyContents')}</span>
            </button>
          )}
          {download}
          <button type="button" className={cn(BUTTON, WIDE_TOOL)} onClick={openExternal}>
            <ExternalLink className="h-3.5 w-3.5" />
            {t('attachment.openExternal')}
          </button>
          <div className="min-[760px]:hidden">
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button type="button" className={BUTTON} aria-label={t('detail.more')} title={t('detail.more')}>
                  <Ellipsis className="h-3.5 w-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="z-[10010]">
                {canShowSource && (
                  <DropdownMenuItem disabled={source} onSelect={reload}>
                    <RotateCw className="h-3.5 w-3.5" />
                    {t('htmlBlock.reload')}
                  </DropdownMenuItem>
                )}
                {canShowRaw && (
                  <DropdownMenuCheckboxItem checked={source} onCheckedChange={setSource}>
                    {t('attachment.viewRaw')}
                  </DropdownMenuCheckboxItem>
                )}
                <DropdownMenuItem onSelect={openExternal}>
                  <ExternalLink className="h-3.5 w-3.5" />
                  {t('attachment.openExternal')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </>
      }
    >
      {body}
    </PreviewDialog>
  );
}
