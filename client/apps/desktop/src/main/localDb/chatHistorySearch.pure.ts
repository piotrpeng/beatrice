/**
 * chatHistorySearch.pure.ts —— chatHistorySearch 引擎里"零 IO、零 electron 依赖"的
 * 纯逻辑(RRF 融合 + FTS query 构造), 抽出来便于单测。
 *
 * 与 renderer/features/cc-agent/lib/sessionSearch.ts 同思路: 把无副作用的计算从
 * 带 sqlite / embedding / electron 依赖的主引擎里剥离, 让单测不必 mock 整个环境。
 * 主引擎 chatHistorySearch.ts import 这里的函数。
 */
// Modified by the Kwork project.

/** RRF 平滑常数(业界惯用 60); 越大越削弱头部排名优势。 */
export const RRF_K = 60;

export interface FusedEntry {
  messageId: string;
  score: number;
  /** 1-based FTS 排名; 未被 FTS 召回则 null。 */
  ftsRank: number | null;
  /** 1-based 向量排名; 未被向量召回则 null。 */
  vectorRank: number | null;
}

/**
 * Reciprocal Rank Fusion: score(d) = Σ_arm 1 / (k + rank_arm(d)), rank 为 1-based。
 * 两路命中同一 doc 时分数相加(共识加权)。同分按 messageId 字典序兜底, 保证确定性
 * (可测、分页稳定)。
 *
 * @param ftsRanked FTS arm 命中的 messageId, 按相关度降序(best first)
 * @param vecRanked 向量 arm 命中的 messageId, 按距离升序(best first)
 */
export function fuseRRF(
  ftsRanked: readonly string[],
  vecRanked: readonly string[],
  k: number = RRF_K,
): FusedEntry[] {
  const map = new Map<string, FusedEntry>();
  const accum = (id: string, rank0: number, arm: 'fts' | 'vec') => {
    let e = map.get(id);
    if (!e) {
      e = { messageId: id, score: 0, ftsRank: null, vectorRank: null };
      map.set(id, e);
    }
    e.score += 1 / (k + rank0 + 1);
    if (arm === 'fts') e.ftsRank = rank0 + 1;
    else e.vectorRank = rank0 + 1;
  };
  ftsRanked.forEach((id, i) => accum(id, i, 'fts'));
  vecRanked.forEach((id, i) => accum(id, i, 'vec'));
  return [...map.values()].sort(
    (a, b) => b.score - a.score || a.messageId.localeCompare(b.messageId),
  );
}

/** trigram 索引的最小可查片段长度(码点)。短于此的片段进不了索引。 */
const TRIGRAM_MIN = 3;
/** MATCH 表达式的片段数上限, 防超长查询。 */
const MAX_MATCH_TOKENS = 32;

// 不靠空格分词的书写系统: 它们的连续串是整句而非单词, 必须切片才查得动。
const CJK_CHARS = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
const CJK_SPLIT = new RegExp(`([${CJK_CHARS}]+)`, 'u');
const IS_CJK = new RegExp(`^[${CJK_CHARS}]`, 'u');

/**
 * 把自然语言 query 转成 FTS5 MATCH 表达式。
 *
 * messages_fts 用 trigram 分词(0095 起), 引号串按**子串**匹配而非整 token 相等:
 *  - 非 CJK 片段本身就是词, 整段包裹即可("vpn" 能命中「通过vpn隧道」这种粘连串)
 *  - CJK 片段是整句, 整句子串匹配过严, 切成滑动 3 字窗口 OR 起来最大化召回,
 *    相关度交给 bm25 + RRF 裁决
 * 双引号包裹同时中和 FTS 操作符 - * : ( ) " 等(防注入/语法错)。
 * 无有效片段 → null(跳过 FTS arm)。
 *
 * ponytail: trigram 查不了短于 3 码点的片段("PR"、"CI"、单个汉字), 这类片段直接丢弃;
 * 真要覆盖得再挂一张 unicode61 影子表或换 ICU 分词器。
 */
export function buildFtsMatch(query: string): string | null {
  const runs = query.match(/[\p{L}\p{N}]+/gu);
  if (!runs) return null;

  const grams = new Set<string>();
  for (const run of runs) {
    for (const segment of run.split(CJK_SPLIT)) {
      const chars = [...segment];
      if (chars.length < TRIGRAM_MIN) continue;
      if (!IS_CJK.test(segment)) {
        grams.add(segment);
        continue;
      }
      for (let i = 0; i + TRIGRAM_MIN <= chars.length; i += 1) {
        grams.add(chars.slice(i, i + TRIGRAM_MIN).join(''));
      }
    }
  }
  if (grams.size === 0) return null;

  return [...grams]
    .slice(0, MAX_MATCH_TOKENS)
    .map((g) => `"${g.replace(/"/g, '""')}"`)
    .join(' OR ');
}
