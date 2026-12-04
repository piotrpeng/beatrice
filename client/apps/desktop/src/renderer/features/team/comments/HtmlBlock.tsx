/**
 * 描述、评论、对话里的 ```html 代码块就地渲染（照 Multica html-block-preview + dynamic-block）：
 * 标题栏写 `title="…"` 给的名字（没给写「HTML」），右边「预览 | 源码」、重新加载（看源码时不可点）、全屏、复制；预览是隔离页（issues/preview HtmlFrame），
 * 跟着内容长高，超过 480px 在框里滚动，全屏看完整的。只在 Team 的渲染路径（TeamMarkdown）开，Solo 的代码块不变。
 */
import { AppWindow, Check, Copy, Maximize2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { DIALOG_ICON_BUTTON } from '../issues/DialogHeader';
import { HtmlFrame, PreviewDialog, ReloadButton } from '../issues/preview';

/** 围栏 info 串里语言后面的 `title="…"`（也认单引号和不带引号的一个词） */
export function fenceTitle(meta: string | null): string | null {
  const m = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(meta ?? '');
  const title = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  return title || null;
}

const TAB = 'h-[22px] rounded px-2 text-xs transition-colors';
const ICON = 'flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]';

export function HtmlBlock({ html, title }: { html: string; title: string | null }) {
  const { t } = useTranslation('teamIssues');
  const [source, setSource] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [fullReloads, setFullReloads] = useState(0);
  const name = title || 'HTML';
  const copy = () =>
    void navigator.clipboard
      ?.writeText(html)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {});
  return (
    // 点块里的按钮 / 全屏弹窗（portal，React 事件照样冒泡）不当成点了外面（描述「点击编辑」、评论右键菜单）
    <div
      className="my-3 overflow-hidden rounded-[12px] border border-[var(--msg-code-block-border)]"
      data-html-block
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div className="flex h-9 items-center gap-2 border-b border-[var(--msg-code-block-border)] bg-[var(--msg-code-block-bg)] pl-3 pr-1.5">
        <AppWindow aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
        <span className={cn('min-w-0 truncate text-xs font-medium', !title && 'text-[var(--text-secondary)]')}>{name}</span>
        {title && <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 text-[11px] text-[var(--text-secondary)]">HTML</span>}
        <span className="flex-1" />
        <div role="tablist" aria-label={t('htmlBlock.view')} className="flex shrink-0 gap-0.5 rounded-md bg-[var(--surface-chip)] p-0.5">
          <button type="button" role="tab" aria-selected={!source} className={cn(TAB, !source && 'bg-[var(--surface-elevated)]')} onClick={() => setSource(false)}>
            {t('htmlBlock.preview')}
          </button>
          <button type="button" role="tab" aria-selected={source} className={cn(TAB, source && 'bg-[var(--surface-elevated)]')} onClick={() => setSource(true)}>
            {t('htmlBlock.source')}
          </button>
        </div>
        <ReloadButton className={cn(ICON, 'disabled:opacity-40 disabled:hover:bg-transparent')} disabled={source}
          onReload={() => setReloads((n) => n + 1)} />
        <TeamTip text={t('htmlBlock.fullscreen')}>
          <button type="button" className={ICON} aria-label={t('htmlBlock.fullscreen')} onClick={() => setFullscreen(true)}>
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </TeamTip>
        <TeamTip text={copied ? t('htmlBlock.copied') : t('htmlBlock.copy')}>
          <button type="button" className={ICON} aria-label={copied ? t('htmlBlock.copied') : t('htmlBlock.copy')} onClick={copy}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
        </TeamTip>
      </div>
      {/* 看源码时预览留着不卸载，切回来不用重跑 */}
      <div hidden={source}>
        <HtmlFrame key={reloads} html={html} title={name} autoHeight />
      </div>
      {source && (
        <pre className="max-h-[480px] overflow-auto bg-[var(--msg-code-block-bg)] p-3 font-mono text-[length:var(--app-code-font-size)] leading-[1.5]">
          <code>{html}</code>
        </pre>
      )}
      {fullscreen && (
        <PreviewDialog title={name} onClose={() => setFullscreen(false)}
          actions={<ReloadButton className={DIALOG_ICON_BUTTON} onReload={() => setFullReloads((n) => n + 1)} />}>
          <HtmlFrame key={fullReloads} html={html} title={name} />
        </PreviewDialog>
      )}
    </div>
  );
}
