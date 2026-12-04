/**
 * /issues 顶行的窗口拖拽归属。
 *
 * 现场:顶部曾叠 InvisibleWindowDragStrip(高 50px),而刷新按钮在 header 的
 * pt-8 里、占 y≈32~60px —— 上半截落在拖拽区内。Electron 的 drag 区是纯几何判定、
 * 吃掉全部鼠标事件(pointer-events:none 不解除),而 no-drag 挖洞只对 drag 元素的
 * **后代**生效,兄弟节点上的按钮挖不了洞:点刷新大多数时候没反应。
 *
 * 断言走源码文本而不是 DOM:拖拽归属是 -webkit-app-region 的几何行为,jsdom 里
 * 渲染不出来(测试还把 windowDrag 整个 mock 成空样式)。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const source = readFileSync(
  fileURLToPath(new URL('../IssueTrackerFeatureLayout.tsx', import.meta.url)),
  'utf8',
);

describe('IssueTrackerFeatureLayout 顶行拖拽', () => {
  it('不叠 InvisibleWindowDragStrip(它会吞掉刷新按钮的点击)', () => {
    // 只认「用了」,不认注释里提到它(下面那段注释就要讲清为什么不能用)。
    expect(source).not.toMatch(/<InvisibleWindowDragStrip|import[^;]*InvisibleWindowDragStrip/);
  });

  it('header 自己是拖拽区,刷新按钮 no-drag 挖洞', () => {
    expect(source).toContain('<header className="flex shrink-0 items-center gap-3 px-6 pb-3 pt-8" style={WINDOW_DRAG_STYLE}>');
    // 挖洞必须挂在按钮本身(header 的后代),挂到别处不生效。
    expect(source).toMatch(/onClick=\{refresh\}[\s\S]{0,120}style=\{WINDOW_NO_DRAG_STYLE\}/);
  });
});
