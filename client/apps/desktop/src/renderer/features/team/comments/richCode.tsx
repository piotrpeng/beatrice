/**
 * 编辑器里的代码块（照 Multica code-block-view）：
 * - 右上角块头：语言（点开直接改，回车或离开输入框生效）、复制；语言写 mermaid / html 时多一个「预览 / 源码」切换。
 * - 语法高亮：用 highlight.js 把代码切成区间，挂成行内装饰，颜色和详情页（rehype-highlight 同一批语言）一致；
 *   只在这个块的文字或语言变了才重算（没动的块沿用上次的结果）。
 * - mermaid 预览画在源码上面（和详情页同一个 MarkdownMermaidBlock）；html 预览是 HtmlFrame 的隔离页（ADR-0025 8b 的
 *   cindy-mcp-app 协议页，sandbox 不给 same-origin），预览打开时源码收起；停笔 400ms 后才重画，不跟着每次按键闪。
 */
import { Node, textblockTypeInputRule } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from '@tiptap/react';
import hljs from 'highlight.js/lib/common';
import { Check, Code2, Copy, Eye, Maximize2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { MarkdownMermaidBlock } from '@/components/chat/MarkdownMermaidBlock';
import {
  CHAT_CODE_CLASS,
  CHAT_CODE_SURFACE_CLASS,
  CHAT_ICON_BUTTON_CLASS,
} from '@/components/chat/chatChrome';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { DIALOG_ICON_BUTTON } from '../issues/DialogHeader';
import { HtmlFrame, PreviewDialog, ReloadButton } from '../issues/preview';
import { movePicker, scrollPickerRowIntoView } from '../components/pickerKeys';
import { TeamTip } from '../components/TeamTip';

// ---------------------------------------------------------------- 语法高亮

/** 超过这个长度不高亮（整块同步切分会卡输入） */
const HIGHLIGHT_MAX_CHARS = 20_000;
const ENTITY: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#x27;': "'",
};

export type CodeSpan = readonly [from: number, to: number, className: string];

/** 围栏 info 串（`html title="x"`）里的语言名 */
export function splitFenceInfo(info: unknown): { language: string | null; meta: string | null } {
  const text = String(info ?? '').trim();
  const match = /^(\S+)(?:\s+(.*))?$/.exec(text);
  if (!match) return { language: null, meta: null };
  const language = match[1];
  if (language.includes('=') || language.startsWith('{') || language.startsWith('[')) return { language: null, meta: text };
  return { language, meta: match[2] || null };
}

export const fenceLanguage = (info: unknown): string =>
  splitFenceInfo(info).language?.toLowerCase() ?? '';

/** highlight.js 输出的 `<span class="hljs-x">…</span>` → 代码文字里的 [起, 止, class]；不认识的语言返回空 */
export function highlightSpans(code: string, info: unknown): CodeSpan[] {
  const language = fenceLanguage(info);
  if (!language || !code || code.length > HIGHLIGHT_MAX_CHARS || !hljs.getLanguage(language))
    return [];
  const html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
  const spans: CodeSpan[] = [];
  const open: { from: number; cls: string }[] = [];
  let pos = 0;
  for (const m of html.matchAll(/<span class="([^"]*)">|<\/span>|[^<]+/g)) {
    if (m[1] !== undefined) open.push({ from: pos, cls: m[1] });
    else if (m[0] === '</span>') {
      const s = open.pop();
      if (s && pos > s.from) spans.push([s.from, pos, s.cls]);
    } else pos += m[0].replace(/&(?:amp|lt|gt|quot|#x27);/g, (e) => ENTITY[e]).length;
  }
  return spans;
}

/** 没动过的块在 ProseMirror 里是同一个节点对象，按它缓存就是「只在该块变了才重算」 */
const spanCache = new WeakMap<PMNode, CodeSpan[]>();

function highlightDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'codeBlock') return;
    let spans = spanCache.get(node);
    if (!spans)
      spanCache.set(node, (spans = highlightSpans(node.textContent, node.attrs.language)));
    for (const [from, to, cls] of spans)
      decorations.push(Decoration.inline(pos + 1 + from, pos + 1 + to, { class: cls }));
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

const highlightKey = new PluginKey<DecorationSet>('teamCodeHighlight');
const highlightPlugin = () =>
  new Plugin<DecorationSet>({
    key: highlightKey,
    state: {
      init: (_, { doc }) => highlightDecorations(doc),
      apply: (tr, old) => (tr.docChanged ? highlightDecorations(tr.doc) : old),
    },
    props: { decorations: (state) => highlightKey.getState(state) },
  });

// ---------------------------------------------------------------- 块视图

const PREVIEW_DEBOUNCE_MS = 400;
const LANGUAGE_HINTS = [
  'bash',
  'css',
  'diff',
  'html',
  'java',
  'javascript',
  'json',
  'markdown',
  'mermaid',
  'python',
  'sql',
  'typescript',
  'xml',
  'yaml',
];

function useDebounced<T>(value: T, ms: number): T {
  const [out, setOut] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setOut(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return out;
}

const HEADER_BUTTON = cn(
  CHAT_ICON_BUTTON_CLASS,
  'h-7 w-7 border border-[var(--msg-code-block-border)] bg-[var(--msg-code-block-bg)] text-[var(--msg-tool-text)]',
);

function CodeLanguagePicker({ language, label, editable, onCommit, onReturnToEditor }: {
  language: string;
  label: string;
  editable: boolean;
  onCommit: (language: string | null) => void;
  onReturnToEditor: () => void;
}) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  const options = LANGUAGE_HINTS.filter((hint) => hint.includes(query.trim().toLowerCase()));
  const expanded = editable && open && options.length > 0;

  useEffect(() => scrollPickerRowIntoView(list.current), [active]);

  const select = (value: string) => {
    if (!input.current) return;
    input.current.value = value;
    input.current.blur();
    onReturnToEditor();
  };

  return (
    <Popover open={expanded} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <input
          ref={input}
          role="combobox"
          aria-label={label}
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-activedescendant={expanded && active >= 0 ? `${listId}-${active}` : undefined}
          defaultValue={language}
          readOnly={!editable}
          spellCheck={false}
          placeholder={label}
          className="h-7 w-24 rounded-md bg-transparent px-1.5 text-right text-xs text-[var(--text-tertiary)] outline-none placeholder:text-[var(--text-placeholder)] focus:bg-[var(--surface-hover)] focus:text-[var(--text-primary)]"
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setActive(-1);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (!editable || event.nativeEvent.isComposing) return;
            const next = movePicker(event, active, options.length);
            if (next !== null) {
              setActive(next);
              setOpen(true);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              select((expanded && options[active]) || event.currentTarget.value);
            } else if (event.key === 'Escape') {
              event.currentTarget.value = language;
              event.currentTarget.blur();
            }
          }}
          onBlur={(event) => {
            setOpen(false);
            setQuery('');
            setActive(-1);
            const next = splitFenceInfo(event.currentTarget.value).language;
            if (editable && (next ?? '') !== language) onCommit(next);
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="end"
        role="presentation"
        className="z-[10010] w-40 p-1"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (event.target === input.current) event.preventDefault();
        }}
      >
        <div ref={list} id={listId} role="listbox" aria-label={label} data-picker-keys=""
          className="max-h-[min(12rem,var(--radix-popover-content-available-height))] overflow-auto">
          {options.map((option, index) => (
            <button key={option} type="button" role="option" tabIndex={-1}
              id={`${listId}-${index}`} aria-selected={index === active}
              className="flex w-full rounded-md px-2 py-1.5 text-left text-13 hover:bg-[var(--surface-hover)] aria-selected:bg-[var(--surface-hover)]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => select(option)}
            >
              {option}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function CodeBlockView({ node, editor, updateAttributes }: NodeViewProps) {
  const { t } = useTranslation('teamIssues');
  const { t: tc } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [fullReloads, setFullReloads] = useState(0);
  const language = String(node.attrs.language ?? '');
  const kind = ['mermaid', 'html'].find((k) => k === fenceLanguage(language)) ?? null;
  const code = node.textContent;
  // 新建的空块先看源码（要打字）；载入时已有内容的直接看预览
  const [preview, setPreview] = useState(() => code.trim().length > 0);
  const shown = useDebounced(kind && preview ? code : '', PREVIEW_DEBOUNCE_MS);
  const hideSource = kind === 'html' && preview && code.trim().length > 0;
  const copyLabel = copied
    ? tc('chat.markdownRenderer.codeCopied')
    : tc('chat.markdownRenderer.copyCode');
  const toggleLabel = preview ? t('codeBlock.showSource') : t('codeBlock.showPreview');

  return (
    <NodeViewWrapper className="my-2">
      {kind && preview && shown.trim() && (
        <div
          contentEditable={false}
          data-code-preview={kind}
          className={cn(
            'mb-1',
            kind === 'html' &&
              'overflow-hidden rounded-[12px] border border-[var(--msg-code-block-border)]',
          )}
        >
          {kind === 'mermaid' ? (
            <MarkdownMermaidBlock raw={shown} />
          ) : (
            <HtmlFrame key={reloads} html={shown} title="HTML" autoHeight />
          )}
        </div>
      )}
      <div className="group relative">
        <div
          contentEditable={false}
          className={cn(
            'absolute right-2 top-2 z-10 flex items-center gap-1 transition-opacity',
            !kind && !language ? 'opacity-0' : 'opacity-70',
            'group-hover:opacity-100 focus-within:opacity-100',
          )}
        >
          <CodeLanguagePicker
            key={language}
            language={language}
            label={t('codeBlock.language')}
            editable={editor.isEditable}
            onCommit={(next) => updateAttributes({ language: next })}
            onReturnToEditor={() => editor.commands.focus()}
          />
          {kind && (
            <TeamTip text={toggleLabel}>
              <button
                type="button"
                aria-label={toggleLabel}
                aria-pressed={preview}
                className={HEADER_BUTTON}
                onClick={() => setPreview((v) => !v)}
              >
                {preview ? <Code2 className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </TeamTip>
          )}
          {kind === 'html' && preview && <ReloadButton className={HEADER_BUTTON} onReload={() => setReloads((n) => n + 1)} />}
          {kind === 'html' && (
            <TeamTip text={t('htmlBlock.fullscreen')}>
              <button
                type="button"
                aria-label={t('htmlBlock.fullscreen')}
                className={HEADER_BUTTON}
                onClick={() => setFullscreen(true)}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            </TeamTip>
          )}
          <TeamTip text={copyLabel}>
            <button
              type="button"
              aria-label={copyLabel}
              className={HEADER_BUTTON}
              onClick={() =>
                void navigator.clipboard.writeText(code).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                })
              }
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </button>
          </TeamTip>
        </div>
        {/* 源码收起时只是看不见：<pre> 必须留在文档里，ProseMirror 才接得住光标和输入 */}
        <pre
          className={cn(
            CHAT_CODE_SURFACE_CLASS,
            CHAT_CODE_CLASS,
            'whitespace-pre-wrap break-all p-4',
            hideSource && 'sr-only',
          )}
          aria-hidden={hideSource ? true : undefined}
        >
          <NodeViewContent<'code'> as="code" />
        </pre>
      </div>
      {fullscreen && (
        <PreviewDialog title="HTML" onClose={() => setFullscreen(false)}
          actions={<ReloadButton className={DIALOG_ICON_BUTTON} onReload={() => setFullReloads((n) => n + 1)} />}>
          <HtmlFrame key={fullReloads} html={code} title="HTML" />
        </PreviewDialog>
      )}
    </NodeViewWrapper>
  );
}

export const CodeBlock = Node.create({
  name: 'codeBlock',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  addAttributes: () => ({
    language: {
      default: null,
      parseHTML: (el) => el.getAttribute('data-language'),
      renderHTML: ({ language }) => language ? { 'data-language': language } : {},
    },
    meta: {
      default: null,
      parseHTML: (el) => el.getAttribute('data-meta'),
      renderHTML: ({ meta }) => meta ? { 'data-meta': meta } : {},
    },
  }),
  parseHTML: () => [{ tag: 'pre', preserveWhitespace: 'full' }],
  renderHTML: ({ HTMLAttributes }) => ['pre', HTMLAttributes, ['code', 0]],
  addNodeView: () => ReactNodeViewRenderer(CodeBlockView),
  addProseMirrorPlugins: () => [highlightPlugin()],
  addInputRules() {
    return [
      textblockTypeInputRule({
        find: /^```([\w+#-]+)?\s$/,
        type: this.type,
        getAttributes: (m) => ({ language: m[1] || null }),
      }),
    ];
  },
});
