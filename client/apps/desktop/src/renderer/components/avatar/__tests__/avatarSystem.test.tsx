// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { Avatar } from '../Avatar';
import { AvatarControl } from '../AvatarControl';
import { AvatarStack, stackMask } from '../AvatarStack';
import { AVATAR_PRESETS, AVATAR_SERIES, fallbackPreset, presetOf, presetValue } from '../library';
import { ZoomableAvatar } from '../ZoomableAvatar';

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never;

afterEach(cleanup);

const face = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-avatar]')!;

describe('头像库', () => {
  it('一个文件夹一个系列，按文件名序号排，存 preset:<系列>/<名字>', () => {
    expect(AVATAR_SERIES).toEqual(['ai-models', 'steins-gate', 'umineko']);
    expect(presetOf('preset:ai-models/DeepSeek')?.name).toBe('DeepSeek');
    expect(AVATAR_PRESETS.filter((p) => p.series === 'steins-gate').map((p) => p.name).slice(0, 2)).toEqual(['okabe', 'kurisu']);
    expect(AVATAR_PRESETS.filter((p) => p.series === 'umineko')).toHaveLength(11);
    expect(presetOf('preset:steins-gate/kurisu')?.name).toBe('kurisu');
    expect(presetOf('icon:bot')).toBeUndefined();
    expect(presetOf('preset:steins-gate/nobody')).toBeUndefined();
  });

  it('没设头像时按名字取一张：同名稳定，前缀相同也散开', () => {
    expect(fallbackPreset('acc-ux-前端助手').key).toBe(fallbackPreset('acc-ux-前端助手').key);
    expect(fallbackPreset('acc-ux-前端助手').key).not.toBe(fallbackPreset('acc-ux-后端工程师').key);
  });
});

describe('Avatar', () => {
  it('所有身份都是按边长 22% 的圆角方形；人没有名字时是人形图标', () => {
    for (const kind of ['member', 'employee', 'squad', 'system', 'space'] as const) {
      const { container, unmount } = render(<Avatar kind={kind} name="Alice" size="2xl" />);
      expect(face(container).style.borderRadius).toBe('12px');
      expect(face(container).style.width).toBe('56px');
      unmount();
    }
    const member = render(<Avatar kind="member" name="alice" size="lg" />);
    expect(face(member.container).style.borderRadius).toBe('7px');
    expect(face(member.container).textContent).toBe('A');
    member.unmount();
    const round = render(<Avatar kind="member" name="alice" size="md" round />);
    expect(face(round.container).style.borderRadius).toBe('9999px');
    round.unmount();
    const anonymous = render(<Avatar kind="member" name="" />);
    expect(face(anonymous.container).querySelector('svg')).toBeTruthy();
  });

  it('数字员工：存的预设、库里没有时按名字兜底，上传的图加载失败也落到兜底', () => {
    const kurisu = render(<Avatar kind="employee" name="x" avatar="preset:steins-gate/kurisu" />);
    expect(face(kurisu.container).dataset.avatarPreset).toBe('steins-gate/kurisu');
    kurisu.unmount();
    const legacy = render(<Avatar kind="employee" name="Bot" avatar="icon:bot" />);
    expect(face(legacy.container).dataset.avatarPreset).toBe(fallbackPreset('Bot').key);
    legacy.unmount();
    const uploaded = render(<Avatar kind="employee" name="Bot" avatar="data:image/png;base64,AAAA" />);
    expect(face(uploaded.container).dataset.avatarPreset).toBeUndefined();
    fireEvent.error(uploaded.container.querySelector('img')!);
    expect(face(uploaded.container).dataset.avatarPreset).toBe(fallbackPreset('Bot').key);
  });

  it('小队、空间存的表情 / 文字原样显示，空间没设时用名称首字，图加载失败退回首字', () => {
    const squad = render(<Avatar kind="squad" name="前端组" avatar="🚀" />);
    expect(face(squad.container).textContent).toBe('🚀');
    squad.unmount();
    const space = render(<Avatar kind="space" name="演示空间" avatar="" />);
    expect(face(space.container).textContent).toBe('演');
    space.unmount();
    const member = render(<Avatar kind="member" name="bob" avatar="https://example.invalid/a.png" />);
    fireEvent.error(member.container.querySelector('img')!);
    expect(face(member.container).textContent).toBe('B');
  });
});

describe('头像不画框', () => {
  const inner = (container: HTMLElement) => face(container).firstElementChild as HTMLElement;

  it('有图时不垫底色（任何写死的底色换个背景就成了一圈框），首字 / 图标兜底才垫', () => {
    const image = render(<Avatar kind="employee" name="x" avatar="preset:steins-gate/kurisu" />);
    expect(inner(image.container).className).not.toContain('surface-chip');
    image.unmount();
    const letter = render(<Avatar kind="member" name="alice" />);
    expect(inner(letter.container).className).toContain('surface-chip');
  });

  it('叠放：被压住的头像挖掉后一个外扩 2px 的形状，最上面那个不挖；人数多时末尾跟「+N」', () => {
    const { container } = render(
      <AvatarStack size="md" more={2}>
        <Avatar key="a" kind="member" name="a" size="md" />
        <Avatar key="b" kind="member" name="b" size="md" />
      </AvatarStack>,
    );
    const items = [...container.querySelectorAll<HTMLElement>('[data-avatar-stack] > span')];
    expect(items).toHaveLength(3);
    expect(items.map((s) => Boolean(s.style.maskImage))).toEqual([true, true, false]);
    expect(items.map((s) => s.style.marginLeft)).toEqual(['', '-6px', '-6px']);
    expect(container.querySelector('[data-avatar-more]')!.textContent).toBe('+2');
    expect([...container.querySelectorAll('*')].some((el) => /(^|\s)(border|ring)(-|\s|$)/.test(el.className))).toBe(false);
    cleanup();
    const none = render(
      <AvatarStack size="xs" more={0}>
        <Avatar key="a" kind="member" name="a" size="xs" />
      </AvatarStack>,
    );
    expect(none.container.querySelector('[data-avatar-more]')).toBeNull();
  });

  it('挖的洞：24px、压 6px、缝 2px 时从 x=16 开始，圆角 5+2', () => {
    const svg = decodeURIComponent(stackMask(24, 6, 2));
    expect(svg).toContain("fill-rule='evenodd'");
    expect(svg).toContain('M0 0H24V24H0ZM23 -2');
    expect(svg).toContain('A7 7 0 0 1 16 19V5');
  });
});

describe('AvatarControl', () => {
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'avatar.change' }));
  const popover = () => document.body.querySelector<HTMLElement>('[data-avatar-popover]');

  it('悬停预设时顶部预览换成它，点击才选中并收起', () => {
    const onChange = vi.fn();
    render(<AvatarControl kind="employee" library value="preset:umineko/battler" name="a" onChange={onChange} />);
    open();
    const pop = within(popover()!);
    // 打开时停在当前头像所在的系列，选中态是当前这张
    expect(pop.getByRole('tab', { name: 'avatar.series.umineko' }).getAttribute('aria-selected')).toBe('true');
    expect(pop.getByRole('button', { name: 'Battler', pressed: true })).toBeTruthy();
    fireEvent.click(pop.getByRole('tab', { name: 'avatar.series.steins-gate' }));
    fireEvent.mouseEnter(pop.getByRole('button', { name: 'Kurisu' }));
    const preview = popover()!.querySelector<HTMLElement>('[data-avatar-preview]')!;
    expect(preview.textContent).toContain('Kurisu');
    expect(preview.textContent).toContain('avatar.series.steins-gate');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(pop.getByRole('button', { name: 'Kurisu' }));
    expect(onChange).toHaveBeenCalledWith(presetValue(presetOf('preset:steins-gate/kurisu')!));
    expect(popover()).toBeNull();
  });

  it('新建时没选头像（placeholder）：触发器和预览都是占位、不画兜底图；悬停预览、选中后才出现头像', () => {
    const onChange = vi.fn();
    const { container, rerender } = render(<AvatarControl kind="employee" library value="" name="Bot" placeholder onChange={onChange} />);
    expect(container.querySelector('[data-avatar]')).toBeNull();
    open();
    fireEvent.click(within(popover()!).getByRole('tab', { name: 'avatar.series.steins-gate' }));
    const previewFace = () => popover()!.querySelector<HTMLElement>('[data-avatar-preview]')!.parentElement!.querySelector('[data-avatar]');
    expect(previewFace()).toBeNull();
    expect(popover()!.querySelector('[data-avatar-preview]')!.textContent).toContain('avatar.unset');
    fireEvent.mouseEnter(within(popover()!).getByRole('button', { name: 'Kurisu' }));
    expect(previewFace()).not.toBeNull();
    fireEvent.click(within(popover()!).getByRole('button', { name: 'Kurisu' }));
    expect(onChange).toHaveBeenCalledWith('preset:steins-gate/kurisu');
    rerender(<AvatarControl kind="employee" library value="preset:steins-gate/kurisu" name="Bot" placeholder onChange={onChange} />);
    expect(face(container).dataset.avatarPreset).toBe('steins-gate/kurisu');
  });

  it('人只有上传，没有页签；恢复默认只在有值时出现', () => {
    const onReset = vi.fn();
    const { rerender } = render(<AvatarControl kind="member" value="" name="a" onReset={onReset} />);
    open();
    expect(within(popover()!).queryByRole('tablist')).toBeNull();
    expect(within(popover()!).queryByText('avatar.reset')).toBeNull();
    const pick = vi.spyOn(screen.getByTestId('avatar-file'), 'click');
    fireEvent.click(within(popover()!).getByText('avatar.upload'));
    expect(pick).toHaveBeenCalledTimes(1);
    rerender(<AvatarControl kind="member" value="https://example.invalid/a.png" name="a" onReset={onReset} />);
    open();
    fireEvent.click(within(popover()!).getByText('avatar.reset'));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('空间：表情页签悬停预览、点击选中；写 1～2 个字回车选中', () => {
    const onChange = vi.fn();
    render(<AvatarControl kind="space" value="" name="演示空间" emojis={['🚀', '🎯']} onChange={onChange} />);
    open();
    const pop = within(popover()!);
    expect(pop.getByRole('tab', { name: 'avatar.emoji' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.mouseEnter(pop.getByRole('button', { name: '🎯' }));
    expect(popover()!.querySelector('[data-avatar]')!.textContent).toBe('🎯');
    fireEvent.click(pop.getByRole('button', { name: '🚀' }));
    expect(onChange).toHaveBeenLastCalledWith('🚀');
    open();
    const input = within(popover()!).getByRole('textbox', { name: 'avatar.text' });
    fireEvent.change(input, { target: { value: ' 前端组 ' } });
    expect(popover()!.querySelector('[data-avatar]')!.textContent).toBe('前端');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith('前端');
  });
});

describe('ZoomableAvatar', () => {
  it('有图时点开看 256px 大图，首字兜底不能放大', () => {
    render(<ZoomableAvatar kind="employee" name="x" avatar="preset:steins-gate/kurisu" />);
    fireEvent.click(screen.getByRole('button', { name: 'avatar.view' }));
    const zoom = document.body.querySelector<HTMLElement>('[data-avatar-zoom] [data-avatar]')!;
    expect(zoom.style.width).toBe('256px');
    cleanup();
    render(<ZoomableAvatar kind="member" name="Alice" />);
    expect(screen.queryByRole('button', { name: 'avatar.view' })).toBeNull();
  });
});
