/**
 * Team 动效规范（DESIGN.md §14.4，Team 各行）的门禁：Team 代码里的动效只从 token 和共用件来，
 * 不在调用处自己写时长、曲线、转圈。共用件在 components/motion.tsx、LoadStates.tsx、components/ui/collapse.tsx、spinner.tsx。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const TEAM = resolve(__dirname, '..');
const CSS = readFileSync(resolve(TEAM, '../../styles/globals.css'), 'utf8');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

const RULES: Array<[string, RegExp]> = [
  // duration-0 是「不动」，duration-[var(--motion-*)] 走 token；其余数字时长都算写死
  ['写死时长（用 duration-[var(--motion-*)]，颜色 / 透明度过渡直接用默认的 fast）', /\bduration-(?:[1-9]\d*\b|\[\d)/],
  ['写死曲线（用 ease-[var(--motion-ease-*)] 或 motionEase()）', /cubic-bezier\(|ease-\[cubic/],
  ['Tailwind animate-spin（用 components/ui/spinner 的 Spinner）', /\banimate-spin\b/],
  ['transition-all', /\btransition-all\b/],
  ['拖拽松手不落位（用 teamDropAnimation()）', /dropAnimation=\{null\}/],
  ['Web Animations 写死曲线（用 motionEase()）', /easing:\s*['"]/],
];

describe('Team 动效门禁', () => {
  const files = sources(TEAM);

  it.each(RULES)('不出现：%s', (_label, pattern) => {
    const hits = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, i) => (pattern.test(line) ? [`${relative(TEAM, file)}:${i + 1}`] : [])),
    );
    expect(hits).toEqual([]);
  });

  it('Team 的进出场类都走 token：进场 ease-out，退场 ease-in', () => {
    const rules = [...CSS.matchAll(/\.(team-[\w-]+)(\[data-state='(open|closed)'\])?\s*\{[^}]*?animation:\s*([^;]+);/g)];
    expect(rules.length).toBeGreaterThan(0);
    for (const [, name, , state, value] of rules) {
      if (name === 'team-nav-progress-sweep') continue; // 循环扫光：周期是语义例外，曲线仍走 token
      expect(value, name).toMatch(/var\(--motion-(instant|fast|base|enter|exit)\)/);
      // 骨架是「慢慢显出来」：ease-in 让数据紧跟着到时骨架还几乎透明
      const inbound = name === 'team-skeleton' ? 'ease-in' : 'ease-out';
      expect(value, name).toMatch(new RegExp(`var\\(--motion-${state === 'closed' ? 'ease-in' : inbound}\\)`));
    }
  });

  it('新加的 Team 动效类都登记进了减弱动效名单', () => {
    const reduced = CSS.slice(CSS.indexOf('.team-nav-progress-sweep,'), CSS.indexOf("[class*='animate-pulse'] {"));
    for (const name of ['team-enter', 'team-swap', 'team-skeleton']) expect(reduced, name).toContain(`.${name},`);
  });
});
