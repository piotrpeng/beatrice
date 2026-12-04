/**
 * 团队里「谁」的名字和头像只有一个来源：外壳上的团队字典（`issues/catalog.tsx`），按 id 取。
 * 接口里带的 `xxx_avatar` / `xxx_name` 是快照，不一定跟着改名、换头像的实时事件刷新；
 * 只拿名字去查、或页面外面没挂字典，都会退回按名字哈希挑的头像，和别的页面对不上。
 *
 * 这里静态守住三条：
 * 1. 团队页面画成员 / 数字员工 / 小队头像一律走 `ActorAvatar` / `ActorFace`，不直接用 `<Avatar>` / `<AvatarFace>`；
 * 2. `ActorAvatar` / `ActorFace` 必须同时给 `type` 和 `id`；
 * 3. 团队外壳提供字典，外壳外的团队入口按所在空间挂字典，团队页面不自己包；
 * 4. 服务端数据只缓存在 `teamQueryClient` 里（实时事件按 key 失效），不另起模块级缓存：
 *    自己存的 Map 收不到改名、换头像、改状态的事件，只能等 TTL 过期。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const TEAM_ROOT = resolve(__dirname, '..');

// 直接画头像的例外，每个都要写清为什么不走字典
const DIRECT_AVATAR_ALLOWED = new Map<string, string>([
  ['avatar/ActorAvatar.tsx', '字典解析后的唯一画法'],
  ['ModeSwitcher.tsx', '本人账号头像取登录资料；Solo 侧栏也用它，那里没有团队字典'],
  ['onboarding/TeamOnboarding.tsx', '新建空间引导页不在团队外壳里，这时还没有员工'],
  ['templates/TemplateDetail.tsx', '模板里的员工 / 小队是模板自带的定义，不是空间里的对象，没有 id；新建空间引导页（外壳外）也用它'],
]);

const CATALOG_SHELLS = new Set([
  'TeamLayout.tsx', 'TeamIssueWindowLayout.tsx', 'issues/catalog.tsx',
  'pages/settings/TeamSettingsSection.tsx', // Team 设置可能在 Solo 外壳打开
  'comments/TeamRefChip.tsx', // Solo 对话里按引用所属空间读取团队字典
]);

// 模块级缓存的例外：存的不是会被别人改掉的服务端数据
const MODULE_CACHE_ALLOWED = new Map<string, string>([
  ['issues/createFields.ts', '本机 localStorage 里的建任务表单偏好'],
  ['issues/issueRefs.ts', '任务编号 → 任务 id，编号不会换任务'],
  ['issues/detail/IssueFind.tsx', 'Markdown 字符串到可见文字的纯计算，不按任务 ID 缓存服务端记录'],
  ['comments/richCode.tsx', '编辑器文档节点 → 代码高亮结果，纯本地计算'],
]);

function sourceFiles(dir: string, pattern = /\.tsx$/): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path, pattern);
    return pattern.test(entry.name) ? [path] : [];
  });
}

interface Tag {
  file: string;
  line: number;
  name: string;
  attrs: Map<string, ts.JsxAttributeLike>;
  spread: boolean;
}

function jsxTags(file: string): Tag[] {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const tags: Tag[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const attrs = new Map<string, ts.JsxAttributeLike>();
      let spread = false;
      for (const attr of node.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attr)) spread = true;
        else attrs.set(attr.name.getText(source), attr);
      }
      tags.push({
        file: relative(TEAM_ROOT, file).replaceAll('\\', '/'),
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        name: node.tagName.getText(source),
        attrs,
        spread,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return tags;
}

const ALL_TAGS = sourceFiles(TEAM_ROOT).flatMap(jsxTags);
const where = (tag: Tag) => `${tag.file}:${tag.line}`;

/** `kind="space"` 这种字面量才能确定不是「谁」；表达式算出来的一律当成可能是 */
function literalKind(tag: Tag): string | null {
  const attr = tag.attrs.get('kind');
  if (!attr || !ts.isJsxAttribute(attr) || !attr.initializer) return null;
  return ts.isStringLiteral(attr.initializer) ? attr.initializer.text : null;
}

describe('团队里的名字和头像按 id 从团队字典取', () => {
  it('成员 / 数字员工 / 小队头像不直接用 <Avatar>', () => {
    const offenders = ALL_TAGS.filter(
      (tag) =>
        (tag.name === 'Avatar' || tag.name === 'AvatarFace') &&
        !DIRECT_AVATAR_ALLOWED.has(tag.file) &&
        literalKind(tag) !== 'space',
    ).map(where);
    expect(offenders, '改用 ActorAvatar / ActorFace，按 id 从团队字典取头像').toEqual([]);
  });

  it('ActorAvatar / ActorFace 都带 type 和 id', () => {
    const offenders = ALL_TAGS.filter(
      (tag) => (tag.name === 'ActorAvatar' || tag.name === 'ActorFace') && !tag.spread && !(tag.attrs.has('type') && tag.attrs.has('id')),
    ).map(where);
    expect(offenders, '只给名字会退回按名字哈希的头像；拿不到 id 的历史记录显式传 id={null}').toEqual([]);
  });

  it('团队字典只挂在外壳上', () => {
    const offenders = ALL_TAGS.filter((tag) => (tag.name === 'IssueCatalogProvider' || tag.name === 'SpaceCatalogProvider') && !CATALOG_SHELLS.has(tag.file)).map(where);
    expect(offenders, '外壳（TeamLayout、TeamIssueWindowLayout）已经挂了字典，页面不再自己包').toEqual([]);
  });

  it('服务端数据不另起模块级缓存', () => {
    const offenders = sourceFiles(TEAM_ROOT, /\.tsx?$/)
      .map((file) => relative(TEAM_ROOT, file).replaceAll('\\', '/'))
      .filter((file) => !MODULE_CACHE_ALLOWED.has(file))
      .filter((file) => /^(?:export )?(?:const|let) \w*cache\w*\s*(?::[^=]+)?=\s*new (?:Map|WeakMap)\b/im.test(readFileSync(resolve(TEAM_ROOT, file), 'utf8')));
    expect(offenders, '改用 query/ 下的 queryOptions，挂进实时事件的失效规则').toEqual([]);
  });

  it('白名单里的文件都还在，且确实直接画了头像', () => {
    for (const file of DIRECT_AVATAR_ALLOWED.keys()) {
      expect(
        ALL_TAGS.some((tag) => tag.file === file && (tag.name === 'Avatar' || tag.name === 'AvatarFace')),
        `${file} 已不直接画头像，从白名单删掉`,
      ).toBe(true);
    }
  });
});
