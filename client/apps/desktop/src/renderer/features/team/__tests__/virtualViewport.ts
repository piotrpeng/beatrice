/**
 * jsdom 不排版，虚拟列表量出来的可视区高度是 0、一行都不渲染。
 * 测试里让所有元素量出固定尺寸，列表按「可视区能放下多少行」渲染，和真窗口一样。
 */
import { vi } from 'vitest';

export function mockViewport(height = 1000, width = 1200) {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(height);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(width);
}
