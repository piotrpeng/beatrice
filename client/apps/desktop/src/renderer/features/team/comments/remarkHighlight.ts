/**
 * remarkHighlight — 只读渲染里把 `==文字==` 包成 `<mark>`（团队空间的描述 / 评论 / 对话；Solo 聊天不传）。
 *
 * 照 Multica 的 highlightToHtml，但这里没有 rehype-raw（skipHtml），所以在 mdast 上做：把一个段落（标题、单元格、加粗……）
 * 的子节点拼成一行线性文字——代码、链接、图片这类非文字节点占一个占位符，所以代码里的 `==` 天然不算——
 * 用和编辑器同一份规则（highlightMatch）找出高亮，再把中间的节点包进 `data.hName = 'mark'` 的节点。
 * 里面的加粗、链接等照常渲染（`==**加粗**==`）。源码里写成 `\=\=` 的文字节点是用户转义过的字面 `==`，当成占位符跳过。
 */
import type { Parent, PhrasingContent, Root, Text } from 'mdast';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';

import { matchHighlightAt } from './highlightMatch';

const OPAQUE = '\uFFFC';

interface Segment {
  from: number;
  to: number;
  kind: 'normal' | 'delim' | 'inner';
  /** 同一个高亮的 inner 共用一个编号，包进同一个 mark */
  group: number;
}

function lower(children: PhrasingContent[], source: string): PhrasingContent[] | null {
  const starts: number[] = [];
  const plain: boolean[] = [];
  let linear = '';
  for (const child of children) {
    starts.push(linear.length);
    const offsets = child.position;
    const text = child.type === 'text' && !(offsets?.start.offset != null && offsets.end.offset != null && source.slice(offsets.start.offset, offsets.end.offset).includes('\\='));
    plain.push(text);
    linear += text ? (child as Text).value : child.type === 'break' ? '\n' : OPAQUE;
  }
  if (!linear.includes('==')) return null;

  const segments: Segment[] = [];
  let cursor = 0;
  for (let i = linear.indexOf('=='); i !== -1; i = linear.indexOf('==', i)) {
    const hit = matchHighlightAt(linear, i, []);
    if (!hit) {
      i += 1;
      continue;
    }
    const group = segments.length;
    segments.push(
      { from: cursor, to: i, kind: 'normal', group },
      { from: i, to: i + 2, kind: 'delim', group },
      { from: i + 2, to: hit.end - 2, kind: 'inner', group },
      { from: hit.end - 2, to: hit.end, kind: 'delim', group },
    );
    cursor = i = hit.end;
  }
  if (!segments.length) return null;
  segments.push({ from: cursor, to: linear.length, kind: 'normal', group: segments.length });

  const out: PhrasingContent[] = [];
  const inner = new Map<number, PhrasingContent[]>();
  const place = (seg: Segment, node: PhrasingContent) => {
    if (seg.kind === 'delim') return;
    if (seg.kind === 'normal') return void out.push(node);
    let bucket = inner.get(seg.group);
    if (!bucket) {
      bucket = [];
      inner.set(seg.group, bucket);
      out.push({ type: 'highlight', data: { hName: 'mark' }, children: bucket } as unknown as PhrasingContent);
    }
    bucket.push(node);
  };
  children.forEach((child, idx) => {
    const a = starts[idx];
    if (!plain[idx]) {
      const seg = segments.find((s) => a >= s.from && a < s.to);
      if (seg) place(seg, child);
      return;
    }
    const value = (child as Text).value;
    for (const seg of segments) {
      const from = Math.max(a, seg.from);
      const to = Math.min(a + value.length, seg.to);
      if (from >= to) continue;
      place(seg, from === a && to === a + value.length ? child : { type: 'text', value: value.slice(from - a, to - a) });
    }
  });
  return out;
}

const remarkHighlight: Plugin<[], Root> = () => (tree, file) => {
  const source = String(file);
  visit(tree, (node) => {
    const parent = node as Parent;
    if (!Array.isArray(parent.children) || node.type === 'code') return;
    const next = lower(parent.children as PhrasingContent[], source);
    if (next) parent.children = next;
  });
};

export default remarkHighlight;
