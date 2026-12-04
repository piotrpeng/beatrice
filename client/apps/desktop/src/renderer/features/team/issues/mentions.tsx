/**
 * 结构化提及：`[@名字](mention://<member|employee|squad|all>/<id>)`，任务 / 项目不带 @：`[ABC-12](mention://issue/<id>)`、
 * `[项目名](mention://project/<id>)`、`[目标标题](mention://goal/<id>)`（服务端 mentions.py 同一格式，不认目标：目标提及只是链接）。
 * 纯文本 `@名字` 不算提及；TeamMarkdown 把提及渲染成可点的 chip（comments/MentionChip）。
 * 对话输入框里 `/` 选的技能是 `[/名字](slash://skill/<id>)`（照 Multica slash-command-extension），不是提及，服务端不会据此触发任何人，
 * 只在编辑器里当一个 `skill` 种类的 chip、在消息气泡里画成 `/名字`。
 */
import { ImageOff } from 'lucide-react';
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';

import { fenceTitle, HtmlBlock } from '../comments/HtmlBlock';
import { MentionChip } from '../comments/MentionChip';
import { useLinkHoverCard } from '../comments/MentionHoverCard';
import remarkBreaks from '../comments/remarkBreaks';
import remarkHighlight from '../comments/remarkHighlight';
import { AttachmentImage, attachmentRef } from '../comments/attachmentImage';
import { AttachmentReferencePreview, PreviewSequenceProvider, useOpenPreviewItem } from './attachments';
import { collectTeamPreviewSequence, externalImageUrl, imageDimensions, previewBlobId, renderedAttachmentUrl, remarkTeamHtmlImages } from './markdownMedia';
import type { TeamAttachment } from './types';
import { useIssueIdentifierLinks } from './issueRefs';

export type MentionKind = 'member' | 'employee' | 'squad' | 'issue' | 'project' | 'goal' | 'autopilot' | 'all' | 'skill';

export const MENTION_RE = /\[@?(.+?)\]\(mention:\/\/(member|employee|squad|issue|project|goal|autopilot|all)\/([0-9A-Za-z_-]+)\)/g;

/** 任务、项目、自动化是东西不是人，显示时不加 @ */
export const isThingMention = (kind: string) => kind === 'issue' || kind === 'project' || kind === 'goal' || kind === 'autopilot';

/** 提及显示成的文字：人加 @，东西不加，技能加 / */
export const mentionText = (kind: string, label: string) =>
  kind === 'skill' ? `/${label.replace(/^\//, '')}` : isThingMention(kind) ? label : `@${label.replace(/^@/, '')}`;

/** 提及链接换成「@名字」，换行压成空格：一行能看懂 */
export function plainSummary(text: string): string {
  return text
    .replace(MENTION_RE, (_all, label: string, kind: string) => mentionText(kind, label))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 对话输入框里选的技能：`[/名字](slash://skill/<id>)` */
export const SLASH_SKILL_RE = /\[\/((?:[^\]\\]|\\.)+)\]\(slash:\/\/skill\/([0-9A-Za-z_-]+)\)/g;

export function mentionMarkdown(kind: MentionKind, id: string, label: string): string {
  const safe = label.replace(/[[\]]/g, '');
  if (kind === 'skill') return `[/${safe.replace(/^\//, '').replace(/\\/g, '')}](slash://skill/${id})`;
  return isThingMention(kind) ? `[${safe}](mention://${kind}/${id})` : `[@${safe}](mention://${kind}/${id})`;
}

export function parseMentions(content: string): { kind: MentionKind; id: string; label: string }[] {
  const seen = new Set<string>();
  const out: { kind: MentionKind; id: string; label: string }[] = [];
  for (const m of content.matchAll(MENTION_RE)) {
    const key = `${m[2]}:${m[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: m[2] as MentionKind, id: m[3], label: m[1] });
  }
  return out;
}

/** 渲染前把提及换成加粗文字（任务、项目、自动化提及不加 @）。 */
export function displayMentions(content: string): string {
  return content.replace(MENTION_RE, (_all, label: string, kind: string) => `**${mentionText(kind, label)}**`);
}

export function isNote(content: string): boolean {
  return /^\s*\/note(\s|$)/i.test(content);
}

/** 提及换成这个前缀的 https 链接（mention:// 过不了 urlTransform），再由 renderLink 画成 chip。 */
const CHIP_HREF = 'https://mention.kwork.invalid/';
const CHIP_HREF_RE = /^https:\/\/mention\.kwork\.invalid\/(member|employee|squad|issue|project|goal|autopilot|all|skill)\/([0-9A-Za-z_-]+)$/;

export function chipMentions(content: string): string {
  return content
    .replace(MENTION_RE, (_all, label: string, kind: string, id: string) => `[${mentionText(kind, label)}](${CHIP_HREF}${kind}/${id})`)
    .replace(SLASH_SKILL_RE, (_all, label: string, id: string) => `[/${label}](${CHIP_HREF}skill/${id})`);
}

/** 描述 / 评论里的 `attachment://<blob_id>`（图片、文件）：过不了 urlTransform，先换成这个前缀的 https 地址，再由 renderLink / renderImage 画出来。 */
const ATTACHMENT_HREF_RE = /^https:\/\/attachment\.kwork\.invalid\/([0-9A-Za-z_-]+)$/;

export function attachmentLinks(content: string): string {
  return content
    .replace(/\]\(attachment:\/\/([0-9A-Za-z_-]+)(?=[\s)])/g, (_match, id: string) => `](${renderedAttachmentUrl(id)}`)
    .replace(/^( {0,3}\[[^\]]+\]:\s*<?)attachment:\/\/([0-9A-Za-z_-]+)(?=[\s>]|$)/gm,
      (_match, prefix: string, id: string) => prefix + renderedAttachmentUrl(id));
}

export function renderMentionLink(href: string, children: ReactNode): ReactNode {
  const file = ATTACHMENT_HREF_RE.exec(href);
  if (file) return <AttachmentFileLink blobId={file[1]} name={nodeText(children)} />;
  const m = CHIP_HREF_RE.exec(href);
  return m ? <MentionChip kind={m[1] as MentionKind} id={m[2]} label={nodeText(children)} /> : null;
}

export function renderAttachmentImage(src: string, alt: string, size?: { width?: string | number; height?: string | number }): ReactNode {
  const blobId = previewBlobId(src);
  const dimensions = imageDimensions(size?.width, size?.height);
  if (blobId) return <AttachmentImage src={attachmentRef(blobId)} alt={alt} dimensions={dimensions} />;
  // 团队里只认附件和 http(s) 图；员工写的本地路径在这里解析不了，给一个说明，不留破图
  return externalImageUrl(src)
    ? <AttachmentImage src={src} alt={alt} dimensions={dimensions} />
    : <UnresolvedImage name={alt || src} />;
}

/** 正文里显示不了的图（本地路径等）：一行灰字说明，不是破图 */
function UnresolvedImage({ name }: { name: string }) {
  const { t } = useTranslation('teamIssues');
  return (
    <span data-unresolved-image="" className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-[var(--surface-chip)] px-2 py-1 text-xs text-[var(--text-tertiary)]">
      <ImageOff className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{t('image.unresolved', { name })}</span>
    </span>
  );
}

/** 只读渲染里的附件文件链接：点开应用内预览 */
function AttachmentFileLink({ blobId, name }: { blobId: string; name: string }) {
  const [open, setOpen] = useState(false);
  const openAt = useOpenPreviewItem();
  return (
    <>
      <button type="button" data-file-link={blobId} className="text-[var(--msg-link)] underline" onClick={() => openAt?.(blobId) || setOpen(true)}>
        {name}
      </button>
      {open && <AttachmentReferencePreview blobId={blobId} onClose={() => setOpen(false)} />}
    </>
  );
}

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  return nodeText((node as { props?: { children?: ReactNode } }).props?.children);
}

/** ```html 代码块就地渲染（comments/HtmlBlock）；其余语言走默认代码块 */
function renderTeamCodeBlock(language: string, code: string, meta: string | null): ReactNode {
  return language.toLowerCase() === 'html' ? <HtmlBlock html={code} title={fenceTitle(meta)} /> : null;
}

// 高亮靠 text 节点的源码位置，要排在拆换行的前面
const TEAM_REMARK_PLUGINS = [remarkHighlight, remarkBreaks, remarkTeamHtmlImages];

/**
 * 团队空间里的 Markdown（描述、评论、对话）：复用聊天的 MarkdownRenderer，不开本地路径特权；```html 就地渲染（Solo 不开）；
 * 外链悬停出地址卡片（复制 / 打开）；正文里的裸任务编号（ABC-12）查得到就渲染成任务提及（issueRefs）；`==文字==` 显示成高亮（Solo 聊天不开）。
 */
export const TeamMarkdown = memo(function TeamMarkdown({ content, attachments, compactImages = false, cacheStaticComment = false }: {
  content: string; attachments?: readonly TeamAttachment[]; compactImages?: boolean; cacheStaticComment?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const linkCard = useLinkHoverCard(box);
  const linked = useIssueIdentifierLinks(content);
  const outerPreview = useOpenPreviewItem();
  const sequence = useMemo(() => outerPreview ? [] : collectTeamPreviewSequence([{ content, attachments }]),
    [outerPreview, content, attachments]);
  const metadata = useMemo(() => new Map(attachments?.map((attachment) => [attachment.blob_id, attachment])), [attachments]);
  const renderImage = useCallback((src: string, alt: string, size?: { width?: number | string; height?: number | string }) => {
    const blobId = previewBlobId(src);
    const attachment = blobId ? metadata.get(blobId) : undefined;
    const dimensions = imageDimensions(attachment?.image_width, attachment?.image_height) ?? imageDimensions(size?.width, size?.height);
    if (blobId || externalImageUrl(src)) {
      return <AttachmentImage src={blobId ? attachmentRef(blobId) : src} alt={alt} dimensions={dimensions} compact={compactImages} />;
    }
    return renderAttachmentImage(src, alt);
  }, [metadata, compactImages]);
  const rendered = (
    <div ref={box} className="min-w-0 text-sm">
      {linkCard}
      <MarkdownRenderer
        workingDir=""
        content={attachmentLinks(chipMentions(linked))}
        allowPrivilegedLinks={false}
        cacheStaticComment={cacheStaticComment}
        renderLink={renderMentionLink}
        renderImage={renderImage}
        renderCodeBlock={renderTeamCodeBlock}
        extraRemarkPlugins={TEAM_REMARK_PLUGINS}
      />
    </div>
  );
  return sequence.length ? <PreviewSequenceProvider items={sequence}>{rendered}</PreviewSequenceProvider> : rendered;
});
