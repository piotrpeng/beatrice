/**
 * chatHistorySearch.pure 单测 —— RRF 融合 + FTS query 构造的纯逻辑。
 * 不碰 sqlite / embedding / electron, 直接 import 纯模块。
 */
// Modified by the Kwork project.

import { describe, expect, it } from 'vitest';

import { fuseRRF, buildFtsMatch, RRF_K } from '../chatHistorySearch.pure';

describe('fuseRRF', () => {
  it('空输入返回空数组', () => {
    expect(fuseRRF([], [])).toEqual([]);
  });

  it('仅 FTS arm: 保序, ftsRank 1-based, vectorRank 为 null', () => {
    const out = fuseRRF(['a', 'b', 'c'], []);
    expect(out.map((e) => e.messageId)).toEqual(['a', 'b', 'c']);
    expect(out[0].ftsRank).toBe(1);
    expect(out[1].ftsRank).toBe(2);
    expect(out[0].vectorRank).toBeNull();
    // 分数严格递减(排名越靠前分越高)
    expect(out[0].score).toBeGreaterThan(out[1].score);
    expect(out[1].score).toBeGreaterThan(out[2].score);
  });

  it('仅向量 arm: vectorRank 1-based, ftsRank 为 null', () => {
    const out = fuseRRF([], ['x', 'y']);
    expect(out.map((e) => e.messageId)).toEqual(['x', 'y']);
    expect(out[0].vectorRank).toBe(1);
    expect(out[0].ftsRank).toBeNull();
  });

  it('两路都命中同一 doc: 分数相加, 双 rank 都填', () => {
    // 'shared' 在 FTS rank1 + 向量 rank1 → 共识, 应排第一
    const out = fuseRRF(['shared', 'fOnly'], ['shared', 'vOnly']);
    const shared = out.find((e) => e.messageId === 'shared')!;
    expect(shared.ftsRank).toBe(1);
    expect(shared.vectorRank).toBe(1);
    // shared 分 = 2 * 1/(k+1); 单路 doc 分 = 1/(k+1) 或 1/(k+2)
    expect(shared.score).toBeCloseTo(2 / (RRF_K + 1), 10);
    expect(out[0].messageId).toBe('shared'); // 共识命中排首位
  });

  it('同分按 messageId 字典序兜底(确定性)', () => {
    // 'b' 和 'a' 都只在 FTS rank1(分别独立两次调用不现实, 用相同 rank 模拟):
    // 构造两个 doc 同分: fts=['z'], vec=['a'] → 都是各自 arm rank1 → 同分
    const out = fuseRRF(['z'], ['a']);
    expect(out[0].score).toBeCloseTo(out[1].score, 10);
    expect(out.map((e) => e.messageId)).toEqual(['a', 'z']); // 'a' < 'z'
  });

  it('k 越大, 头部分数越低(平滑)', () => {
    const small = fuseRRF(['a'], [], 1)[0].score;
    const large = fuseRRF(['a'], [], 1000)[0].score;
    expect(small).toBeGreaterThan(large);
  });
});

describe('buildFtsMatch', () => {
  it('英文多词 → OR 连接的引号 token', () => {
    expect(buildFtsMatch('login bug')).toBe('"login" OR "bug"');
  });

  it('去重 token', () => {
    expect(buildFtsMatch('bug bug fix')).toBe('"bug" OR "fix"');
  });

  it('剥离 FTS 操作符 / 标点(防注入与语法错)', () => {
    // -, (), :, * 等都不是 \p{L}\p{N}, 被切掉
    expect(buildFtsMatch('foo-bar (baz):*')).toBe('"foo" OR "bar" OR "baz"');
  });

  it('纯标点 / 空串 → null(跳过 FTS arm)', () => {
    expect(buildFtsMatch('')).toBeNull();
    expect(buildFtsMatch('   ')).toBeNull();
    expect(buildFtsMatch('-*:()')).toBeNull();
  });

  it('CJK 整句切成滑动 3 字窗口(整句子串匹配过严, 命中率靠窗口 OR 撑)', () => {
    expect(buildFtsMatch('登录报错')).toBe('"登录报" OR "录报错"');
  });

  it('CJK 句中片段可召回 —— 这正是 unicode61 整句一个 token 搜不到的场景', () => {
    const match = buildFtsMatch('以后别再这样')!;
    expect(match.split(' OR ')).toContain('"以后别"');
  });

  it('粘连的中英混排按书写系统切开, 拉丁片段整段保留', () => {
    // unicode61 下「通过vpn隧道」是一个 token, "vpn" 搜不到
    expect(buildFtsMatch('通过vpn隧道')).toBe('"vpn"');
  });

  it('中英混合: 拉丁词整段, 中文切窗口', () => {
    expect(buildFtsMatch('修复 login 报错原因')).toBe('"login" OR "报错原" OR "错原因"');
  });

  it('短于 3 码点的片段丢弃(trigram 查不了), 全丢则 null', () => {
    // "修复" / "问题" 都是 2 字, 只剩 login
    expect(buildFtsMatch('修复 login 问题')).toBe('"login"');
    expect(buildFtsMatch('PR CI')).toBeNull();
  });

  it('片段数封顶 32, 防超长 MATCH', () => {
    const many = Array.from({ length: 50 }, (_, i) => `tok${i}`).join(' ');
    const out = buildFtsMatch(many)!;
    expect(out.split(' OR ')).toHaveLength(32);
  });
});
