import { describe, expect, it, vi } from 'vitest';

import { movePicker, pickerStep } from '../components/pickerKeys';

const key = (k: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) => ({
  key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...mods,
});

describe('pickerKeys（照 Multica picker-keys）', () => {
  it('↑↓ 和 Ctrl+N/J 往下、Ctrl+P/K 往上，大小写都认', () => {
    expect(pickerStep(key('ArrowDown'))).toBe(1);
    expect(pickerStep(key('ArrowUp'))).toBe(-1);
    for (const k of ['n', 'j', 'N', 'J']) expect(pickerStep(key(k, { ctrlKey: true }))).toBe(1);
    for (const k of ['p', 'k', 'P', 'K']) expect(pickerStep(key(k, { ctrlKey: true }))).toBe(-1);
  });

  it('不带 Ctrl，或还带着 Shift / Alt / Cmd 的字母键不算移动键', () => {
    expect(pickerStep(key('n'))).toBe(0);
    expect(pickerStep(key('n', { ctrlKey: true, shiftKey: true }))).toBe(0);
    expect(pickerStep(key('p', { ctrlKey: true, altKey: true }))).toBe(0);
    expect(pickerStep(key('k', { metaKey: true }))).toBe(0);
    expect(pickerStep(key('x', { ctrlKey: true }))).toBe(0);
  });

  it('movePicker 循环移动，并吃掉这次按键；不是移动键或没有候选就不动', () => {
    const down = key('n', { ctrlKey: true });
    expect(movePicker(down, 2, 3)).toBe(0);
    expect(down.preventDefault).toHaveBeenCalled();
    expect(down.stopPropagation).toHaveBeenCalled();
    expect(movePicker(key('p', { ctrlKey: true }), 0, 3)).toBe(2);
    expect(movePicker(key('ArrowDown'), -1, 3)).toBe(0);
    expect(movePicker(key('ArrowUp'), -1, 3)).toBe(2);
    const other = key('a');
    expect(movePicker(other, 0, 3)).toBeNull();
    expect(other.preventDefault).not.toHaveBeenCalled();
    expect(movePicker(key('ArrowDown'), 0, 0)).toBeNull();
  });
});
