import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { colorRegistry } from '../../../themes/color-registry';
// import 触发整表注册。
import '../../../themes/colors';

/**
 * Team 里引用的 CSS 变量都得有人定义：主题颜色表、渲染进程里的样式表，或 Team 自己就地声明（`[--x:…]` / `'--x':`）。
 * 引用没定义的变量，浏览器当它没写，背景透明、文字继承父级，在所有主题下都坏（曾经的 --success-bg / --bg-primary）。
 */
const RENDERER = fileURLToPath(new URL('../../../', import.meta.url));
const TEAM = join(RENDERER, 'features/team');

const walk = (dir: string, ext: RegExp): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(p, ext);
    return ext.test(e.name) ? [p] : [];
  });

const names = (src: string, re: RegExp) => [...src.matchAll(re)].map((m) => m[1]);

describe('Team 引用的 CSS 变量都有定义', () => {
  it('没有引用未定义的变量', () => {
    const teamSources = walk(TEAM, /\.(tsx?|css)$/).map((f) => [f, readFileSync(f, 'utf8')] as const);
    const defined = new Set<string>([
      ...colorRegistry.getColors().map((c) => c.id),
      ...walk(RENDERER, /\.css$/).flatMap((f) => names(readFileSync(f, 'utf8'), /(?<![\w-])--([\w-]+)\s*:/g)),
      ...teamSources.flatMap(([, s]) => names(s, /(?:\[|['"])--([\w-]+)['"]?\s*:/g)),
    ]);
    const missing = teamSources.flatMap(([f, s]) =>
      names(s, /var\(--([\w-]+)/g)
        .filter((n) => !defined.has(n) && !n.startsWith('radix-'))
        .map((n) => `${f.slice(TEAM.length + 1)}: --${n}`),
    );
    expect([...new Set(missing)]).toEqual([]);
  });
});
