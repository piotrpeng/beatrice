// @vitest-environment jsdom
// 选择器浮层必须带 hideWhenDetached：触发器滚出裁剪它的祖先（预览面板正文、看板列）时收起，不悬在面板外。
// 真正的裁剪判断在 floating-ui 里、要真布局才算得出，jsdom 算不了，这里只守住接线；行为见验收用例。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], actorName: () => '' }),
}));
vi.mock('@/components/ui/popover', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    PopoverContent: (props: { children?: unknown } & Record<string, unknown>) => {
      seen.push(props);
      return <div>{props.children as never}</div>;
    },
  };
});

import { OptionsPicker } from '../pickers';

afterEach(cleanup);

describe('OptionsPicker 浮层接线', () => {
  it('浮层开启 hideWhenDetached，触发器被裁掉时收起', () => {
    render(
      <OptionsPicker
        trigger={<button>pick</button>}
        options={[{ value: 'a', label: '张三' }]}
        selected={[]}
        onSelect={() => {}}
        ariaLabel="picker"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'picker' }));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)?.hideWhenDetached).toBe(true);
  });
});
