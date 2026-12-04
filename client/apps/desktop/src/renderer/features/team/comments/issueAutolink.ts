/**
 * 边打边转任务编号（照 Multica issue-identifier-autolink）：打完 `ABC-12` 再敲空格或标点、或粘贴进带编号的文字时，
 * 查这个编号；是这个团队空间里的任务就把那一段换成任务提及 chip。
 *
 * 查询是异步的：插件把「这次输入带出来的那几段」记在插件状态里，每次改动都随文档映射位置；查回来以后再确认那一段
 * 还是原来的编号（前后仍是边界）才替换，不按编号去全文找，用户没碰过的同名编号不动。打开已有内容不会改写。
 * 同一编号一次编辑里只查一次（查不到也记下）。
 */
import { Extension } from '@tiptap/core';
import type { NodeType } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

export type IssueRefResolver = (identifier: string) => Promise<{ id: string; identifier: string } | null>;

const IDENTIFIER_RE = /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]*-\d+)(?![A-Za-z0-9_-])/g;
const BOUNDARY_RE = /[A-Za-z0-9_-]/;
const META_REMOVE = 'teamIssueAutolinkRemove';

interface Candidate {
  key: number;
  identifier: string;
  from: number;
  to: number;
}

interface State {
  pending: Candidate[];
  seq: number;
}

const key = new PluginKey<State>('teamIssueAutolink');

/** [from, to) 里后面已经跟着边界字符的完整编号（还在打的最后一个不算） */
function collect(state: EditorState, from = 0, to = Number.POSITIVE_INFINITY): Omit<Candidate, 'key'>[] {
  const out: Omit<Candidate, 'key'>[] = [];
  state.doc.descendants((node, pos) => {
    // 代码块和行内代码里的是代码，不转成任务链接
    if (node.type.spec.code) return false;
    if (!node.isText || !node.text || node.marks.some((m) => m.type.spec.code)) return;
    for (const m of node.text.matchAll(IDENTIFIER_RE)) {
      const end = m.index! + m[1].length;
      if (end >= node.text.length) continue;
      const start = pos + m.index!;
      if (pos + end <= from || start >= to) continue;
      out.push({ identifier: m[1], from: start, to: pos + end });
    }
  });
  return out;
}

function fromUserEdit(tr: Transaction, state: EditorState): Omit<Candidate, 'key'>[] {
  if (tr.getMeta('paste') || tr.getMeta('uiEvent') === 'paste') {
    let from = Number.POSITIVE_INFINITY;
    let to = -1;
    tr.mapping.maps.forEach((map) =>
      map.forEach((_a, _b, start, end) => {
        from = Math.min(from, start);
        to = Math.max(to, end);
      }),
    );
    return to < 0 ? [] : collect(state, from, to);
  }
  // 打字：光标前一个字符是刚敲的边界，它前面那个编号
  const caret = state.selection.from;
  return collect(state).filter((c) => c.to === caret - 1);
}

function stillPlain(state: EditorState, c: Candidate): boolean {
  const size = state.doc.content.size;
  if (c.from < 0 || c.to > size || c.from >= c.to) return false;
  if (state.doc.textBetween(c.from, c.to) !== c.identifier) return false;
  const before = c.from > 0 ? state.doc.textBetween(c.from - 1, c.from) : '';
  const after = c.to < size ? state.doc.textBetween(c.to, c.to + 1) : '';
  return !BOUNDARY_RE.test(before) && !BOUNDARY_RE.test(after);
}

/** `mentionNode` 是编辑器里提及 chip 的节点名；`resolve` 用 ref 传进来，编辑器不随它重建 */
export function issueAutolink(mentionNode: string, resolve: { current: IssueRefResolver | undefined }) {
  return Extension.create({
    name: 'teamIssueAutolink',
    addProseMirrorPlugins() {
      const mention: NodeType | undefined = this.editor.schema.nodes[mentionNode];
      if (!mention) return [];
      return [
        new Plugin<State>({
          key,
          state: {
            init: () => ({ pending: [], seq: 0 }),
            apply(tr, value, _old, next) {
              let { pending, seq } = value;
              if (tr.docChanged && pending.length) {
                pending = pending
                  .map((c) => ({ ...c, from: tr.mapping.map(c.from, 1), to: tr.mapping.map(c.to, -1) }))
                  .filter((c) => c.from < c.to);
              }
              const removed = tr.getMeta(META_REMOVE) as number[] | undefined;
              if (removed) pending = pending.filter((c) => !removed.includes(c.key));
              // 撤销 / 重做把编号恢复成纯文本是用户的意思，不再替它换成 chip
              if (tr.docChanged && !removed && !tr.getMeta('preventUpdate') && !tr.getMeta('history$')) {
                const fresh = fromUserEdit(tr, next);
                if (fresh.length) pending = [...pending, ...fresh.map((c) => ({ ...c, key: seq++ }))];
              }
              return pending === value.pending && seq === value.seq ? value : { pending, seq };
            },
          },
          view(view) {
            const results = new Map<string, { id: string; identifier: string } | null>();
            const inFlight = new Set<string>();
            let destroyed = false;

            const applyReady = (v: EditorView) => {
              const st = key.getState(v.state);
              const done = st?.pending.filter((c) => results.has(c.identifier)) ?? [];
              if (!done.length) return;
              const tr = v.state.tr;
              // 从后往前换，前面的位置不受影响
              for (const c of [...done].sort((a, b) => b.from - a.from)) {
                const hit = results.get(c.identifier);
                if (hit && stillPlain(v.state, c)) {
                  tr.replaceWith(c.from, c.to, mention.create({ kind: 'issue', id: hit.id, label: hit.identifier }));
                }
              }
              tr.setMeta(META_REMOVE, done.map((c) => c.key));
              v.dispatch(tr);
            };
            const schedule = () =>
              void Promise.resolve().then(() => {
                if (!destroyed) applyReady(view);
              });

            return {
              update() {
                const st = key.getState(view.state);
                const fn = resolve.current;
                if (!st?.pending.length || !fn) return;
                let ready = false;
                for (const c of st.pending) {
                  if (results.has(c.identifier)) ready = true;
                  else if (!inFlight.has(c.identifier)) {
                    inFlight.add(c.identifier);
                    void fn(c.identifier).then(
                      (hit) => {
                        results.set(c.identifier, hit ?? null);
                        inFlight.delete(c.identifier);
                        schedule();
                      },
                      () => {
                        // 查询失败不记结果（下次再打同一编号还会重查），只放弃这次等着的几段
                        inFlight.delete(c.identifier);
                        if (destroyed) return;
                        const keys = (key.getState(view.state)?.pending ?? []).filter((p) => p.identifier === c.identifier).map((p) => p.key);
                        if (keys.length) view.dispatch(view.state.tr.setMeta(META_REMOVE, keys));
                      },
                    );
                  }
                }
                if (ready) schedule();
              },
              destroy() {
                destroyed = true;
              },
            };
          },
        }),
      ];
    },
  });
}
