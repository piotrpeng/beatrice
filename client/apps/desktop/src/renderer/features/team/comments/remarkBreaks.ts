/**
 * remarkBreaks — 只读渲染里把文字里的单个换行显示成换行（照 Multica 所有只读渲染挂的 remark-breaks；
 * 不加依赖，自己写）。团队空间的描述 / 评论 / 对话 / 员工回复传它；Solo 聊天不传。
 * 只拆 text 节点里的 `\n`：代码块、行内代码是别的节点类型，原样不动。
 */
import type { Parent, PhrasingContent, Root } from 'mdast';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';

const remarkBreaks: Plugin<[], Root> = () => (tree) => {
  visit(tree, 'text', (node, index, parent) => {
    if (index === undefined || !parent || !node.value.includes('\n')) return;
    const out: PhrasingContent[] = [];
    node.value.split('\n').forEach((part, i) => {
      if (i) out.push({ type: 'break' });
      if (part) out.push({ type: 'text', value: part });
    });
    (parent as Parent).children.splice(index, 1, ...(out as never[]));
    return index + out.length;
  });
};

export default remarkBreaks;
