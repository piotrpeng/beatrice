// @vitest-environment jsdom

/** 模型目录的来源文案与目录状态：来源只说是谁（Kwork / Anthropic / ChatGPT），状态按 source 判。 */

import { describe, expect, it } from 'vitest';

import { catalogHealth, catalogSourceLabel, contextBarWidth } from '../AwbModelCatalogSection';

const withModels = (n: number) =>
  ({ availableModels: Array.from({ length: n }, (_, i) => ({ id: `m${i}` })) }) as never;

describe('catalogSourceLabel', () => {
  it('网关模式一律是 Kwork，不分引擎', () => {
    expect(catalogSourceLabel('gateway', 'gateway', 'Anthropic')).toBe('Kwork');
    expect(catalogSourceLabel('gateway-stale', null, 'ChatGPT')).toBe('Kwork');
  });

  it('官方订阅按引擎显示 Anthropic / ChatGPT', () => {
    expect(catalogSourceLabel('anthropic', 'claude_subscription', 'Anthropic')).toBe('Anthropic');
    expect(catalogSourceLabel('chatgpt-stale', 'claude_subscription', 'ChatGPT')).toBe('ChatGPT');
    expect(catalogSourceLabel('static:timeout', null, 'Anthropic')).toBe('Anthropic');
  });

  it('认不出来源时不显示', () => {
    expect(catalogSourceLabel('unavailable', null, 'Anthropic')).toBeNull();
    expect(catalogSourceLabel(null, null, 'ChatGPT')).toBeNull();
  });
});

describe('catalogHealth', () => {
  it('有模型且读到上游 → ok；拿旧目录顶上 → stale', () => {
    expect(catalogHealth({ loading: false, source: 'gateway', capabilities: withModels(2) })).toBe('ok');
    expect(catalogHealth({ loading: false, source: 'chatgpt-stale', capabilities: withModels(2) })).toBe('stale');
    expect(catalogHealth({ loading: false, source: 'static', capabilities: withModels(2) })).toBe('stale');
  });

  it('没有模型：在读 → loading，读完 → unavailable', () => {
    expect(catalogHealth({ loading: true, source: null, capabilities: null })).toBe('loading');
    expect(catalogHealth({ loading: false, source: 'unavailable', capabilities: withModels(0) })).toBe('unavailable');
  });

  it('读到了但 Server 没给这个引擎配模型 → empty，不算读取失败', () => {
    expect(catalogHealth({ loading: false, source: 'chatgpt', capabilities: withModels(0) })).toBe('empty');
  });
});

describe('contextBarWidth', () => {
  it('按当前引擎最大上下文折算，小窗口保底可见', () => {
    expect(contextBarWidth(1_000_000, 1_000_000)).toBe('100%');
    expect(contextBarWidth(272_000, 1_000_000)).toBe('27%');
    expect(contextBarWidth(8_000, 1_000_000)).toBe('8%');
    expect(contextBarWidth(0, 0)).toBe('0%');
  });
});
