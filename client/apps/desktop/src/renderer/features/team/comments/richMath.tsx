/**
 * 编辑器里的公式（照 Multica extensions/math）：`$公式$` 行内、`$$` 包起来的整块，用 KaTeX 显示，点一下改源码，
 * 回车 / 离开输入框生效（块级用 Ctrl/⌘+回车，回车是换行），Esc 放弃；改成空就删掉这个公式。
 * 存回 Markdown 还是 `$…$` / `$$…$$`。行内公式和详情页（remarkStrictInlineMath）同一条规矩：`$` 紧贴公式、
 * 里面没有换行和反引号、收尾 `$` 后面不是数字，「$5 和 $10」仍是普通文字。
 */
import { InputRule, Node } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

/** 行内公式在 Markdown 里的写法（marked 行内扩展和输入规则共用；`^` 由调用方决定） */
export const INLINE_MATH_SOURCE =
  String.raw`\$([^\s$` +
  '`' +
  String.raw`](?:[^$\n` +
  '`' +
  String.raw`]*[^\s$` +
  '`' +
  String.raw`])?)\$`;

function renderMath(expression: string, display: boolean): string {
  return katex.renderToString(expression, {
    displayMode: display,
    throwOnError: false,
    strict: 'ignore',
    errorColor: 'inherit',
  });
}

function MathView({
  node,
  editor,
  updateAttributes,
  deleteNode,
  display,
}: NodeViewProps & { display: boolean }) {
  const { t } = useTranslation('teamIssues');
  const expression = String(node.attrs.expression ?? '');
  // 新插入的空公式直接进编辑
  const [editing, setEditing] = useState(!expression);
  const [draft, setDraft] = useState(expression);
  const closed = useRef(false);
  const html = useMemo(
    () => (expression.trim() ? renderMath(expression, display) : ''),
    [expression, display],
  );
  const previewHtml = useMemo(
    () => (editing && display && draft.trim() ? renderMath(draft, true) : ''),
    [editing, display, draft],
  );

  const finish = (save: boolean, refocus: boolean) => {
    if (closed.current) return;
    closed.current = true;
    // 行内公式写回 Markdown 要满足上面那条规矩：换行、反引号、`$` 换成空格
    const next = (display ? draft : draft.replace(/[\n$`]+/g, ' ')).trim();
    if (save && !next) deleteNode();
    else if (save && next !== expression) updateAttributes({ expression: next });
    else if (!save && !expression) deleteNode();
    setEditing(false);
    if (refocus) editor.commands.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      finish(false, true);
    } else if (e.key === 'Enter' && (!display || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      finish(true, true);
    }
  };
  const field = {
    autoFocus: true,
    value: draft,
    spellCheck: false,
    'aria-label': t('math.source'),
    placeholder: t('math.source'),
    onChange: (e: React.ChangeEvent<HTMLInputElement & HTMLTextAreaElement>) =>
      setDraft(e.target.value),
    onKeyDown,
    onBlur: () => finish(true, false),
    className:
      'rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[length:var(--app-code-font-size)] outline-none',
  };

  return (
    <NodeViewWrapper
      as={display ? 'div' : 'span'}
      contentEditable={false}
      data-math={display ? 'block' : 'inline'}
      className={cn(
        display ? 'my-2 block' : 'inline-block align-baseline',
        editor.isEditable && !editing && 'cursor-pointer rounded hover:bg-[var(--surface-hover)]',
      )}
    >
      {editing ? (
        display ? (
          <>
            <textarea
              {...field}
              rows={3}
              className={cn(field.className, 'block w-full resize-y')}
            />
            {previewHtml && (
              <div
                className="mt-1 overflow-x-auto"
                dangerouslySetInnerHTML={{ __html: previewHtml }}
              />
            )}
          </>
        ) : (
          <input {...field} size={Math.max(6, draft.length + 1)} />
        )
      ) : (
        <span
          role="button"
          tabIndex={-1}
          aria-label={t('math.edit')}
          className={cn(display && 'block overflow-x-auto text-center')}
          onClick={() => {
            if (!editor.isEditable) return;
            closed.current = false;
            setDraft(expression);
            setEditing(true);
          }}
          {...(html
            ? { dangerouslySetInnerHTML: { __html: html } }
            : { children: <span className="text-[var(--text-tertiary)]">{t('math.empty')}</span> })}
        />
      )}
    </NodeViewWrapper>
  );
}

const attrs = { expression: { default: '' } };

/** `$公式$`：边打边转，打完收尾的 `$` 就变成公式 */
export const InlineMath = Node.create({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => attrs,
  parseHTML: () => [
    {
      tag: 'span[data-math-inline]',
      getAttrs: (el) => ({
        expression: (el as HTMLElement).getAttribute('data-math-inline') ?? '',
      }),
    },
  ],
  renderHTML: ({ node }) => [
    'span',
    { 'data-math-inline': node.attrs.expression },
    `$${node.attrs.expression}$`,
  ],
  renderText: ({ node }) => `$${node.attrs.expression}$`,
  addNodeView: () =>
    ReactNodeViewRenderer((props: NodeViewProps) => <MathView {...props} display={false} />),
  addInputRules() {
    const type = this.type;
    return [
      new InputRule({
        find: new RegExp(String.raw`(?<![\\$])` + INLINE_MATH_SOURCE + '$'),
        handler: ({ state, range, match }) => {
          state.tr.replaceWith(range.from, range.to, type.create({ expression: match[1] }));
        },
      }),
    ];
  },
});

/** `$$` 包起来的整块公式 */
export const BlockMath = Node.create({
  name: 'blockMath',
  group: 'block',
  atom: true,
  selectable: true,
  defining: true,
  isolating: true,
  // multiline：Markdown 里是 `$$\n公式\n$$`（true）还是 `$$公式$$` 写在一行（false），存回去保持原样
  addAttributes: () => ({ ...attrs, multiline: { default: true } }),
  parseHTML: () => [
    {
      tag: 'div[data-math-block]',
      getAttrs: (el) => ({ expression: (el as HTMLElement).getAttribute('data-math-block') ?? '' }),
    },
  ],
  renderHTML: ({ node }) => [
    'div',
    { 'data-math-block': node.attrs.expression },
    `$$${node.attrs.expression}$$`,
  ],
  renderText: ({ node }) => `$$${node.attrs.expression}$$`,
  addNodeView: () =>
    ReactNodeViewRenderer((props: NodeViewProps) => <MathView {...props} display />),
});

export const RICH_MATH_EXTENSIONS = [InlineMath, BlockMath];
