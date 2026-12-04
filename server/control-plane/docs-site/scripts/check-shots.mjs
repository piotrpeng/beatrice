// 构建前检查：public/img 下每张图都要在 shots.json 里有截图配方，配方也不能指向不存在的图，否则下次发版重截时会漏。
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const imgs = readdirSync(path.join(root, 'public/img'), { recursive: true })
  .filter((f) => f.endsWith('.webp')).map((f) => f.replaceAll('\\', '/').replace(/\.webp$/, ''));
const shots = Object.keys(JSON.parse(readFileSync(path.join(root, 'scripts/shots.json'), 'utf8')).shots);
const noRecipe = imgs.filter((i) => !shots.includes(i));
const noImage = shots.filter((s) => !imgs.includes(s));
if (noRecipe.length || noImage.length) {
  if (noRecipe.length) console.error(`这些图在 scripts/shots.json 里没有配方：${noRecipe.join(' ')}`);
  if (noImage.length) console.error(`这些配方没有对应的图：${noImage.join(' ')}`);
  process.exit(1);
}
