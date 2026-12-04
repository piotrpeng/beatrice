import { DEEP_LINK_URL_PREFIX } from '../../../../shared/deepLinkSchemes';

const HTML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => HTML[char]);

export function issueTitleLink(spaceId: string, id: string): string {
  return `${DEEP_LINK_URL_PREFIX}team/${encodeURIComponent(spaceId)}/issues/${encodeURIComponent(id)}`;
}

export function titleLinkFormats(label: string, url: string) {
  const text = label.replace(/\s+/g, ' ').trim();
  const markdown = text.replace(/[\\\[\]<>]/g, (char) => '\\' + char);
  return { plain: `[${markdown}](${url})`, html: `<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>` };
}

export async function copyTitleAsLink(label: string, url: string): Promise<void> {
  const { plain, html } = titleLinkFormats(label, url);
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([plain], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      })]);
      return;
    } catch { /* 降级到纯文本剪贴板。 */ }
  }
  await navigator.clipboard.writeText(plain);
}
