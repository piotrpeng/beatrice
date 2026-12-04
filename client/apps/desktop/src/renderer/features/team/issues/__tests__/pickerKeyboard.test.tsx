// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], actorName: () => '' }),
}));

import { issueStatusChoices, OptionsPicker, truncTitle, type PickerOption } from '../pickers';
import type { TeamStatus } from '../types';

afterEach(cleanup);

const OPTIONS: PickerOption[] = [
  { value: '', label: '无负责人', empty: true },
  { value: 'a', label: '张三' },
  { value: 'b', label: '李四', disabled: true },
  { value: 'c', label: 'Carol' },
];

function open(options = OPTIONS) {
  const onSelect = vi.fn();
  render(
    <OptionsPicker
      trigger={<button>pick</button>}
      options={options}
      selected={[]}
      onSelect={onSelect}
      ariaLabel="picker"
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'picker' }));
  return { onSelect, input: screen.getByPlaceholderText('picker.search') };
}

describe('OptionsPicker keyboard and pinyin search', () => {
  it('ArrowDown/ArrowUp wrap around, skip disabled rows, and Enter picks the highlighted one', () => {
    const { onSelect, input } = open();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /张三/ }).hasAttribute('data-highlighted')).toBe(
      true,
    );
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /Carol/ }).hasAttribute('data-highlighted')).toBe(
      true,
    );
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /无负责人/ }).hasAttribute('data-highlighted')).toBe(
      true,
    );
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('typing highlights the first real hit (not the clear row) and Enter picks it', () => {
    const { onSelect, input } = open();
    fireEvent.change(input, { target: { value: 'zs' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('a');
  });

  it('Enter does nothing while an IME is composing (isComposing or keyCode 229)', () => {
    const { onSelect, input } = open();
    fireEvent.change(input, { target: { value: 'carol' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('Enter without a highlight never picks the clear row', () => {
    const { onSelect, input } = open([OPTIONS[0]]);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('finds 张三 by full pinyin, initials, and not by an unrelated query', () => {
    const { input } = open();
    fireEvent.change(input, { target: { value: 'zhangsan' } });
    expect(screen.queryByRole('option', { name: /张三/ })).not.toBeNull();
    expect(screen.queryByRole('option', { name: /Carol/ })).toBeNull();
    fireEvent.change(input, { target: { value: 'zs' } });
    expect(screen.queryByRole('option', { name: /张三/ })).not.toBeNull();
    fireEvent.change(input, { target: { value: 'wang' } });
    expect(screen.queryByRole('option', { name: /张三/ })).toBeNull();
  });
});

describe('OptionsPicker header and wrapped labels (Multica #9389 #9591)', () => {
  it('shows the header above the list and wraps long labels when asked', () => {
    render(
      <OptionsPicker
        trigger={<button>pick</button>}
        options={[{ value: 'p1', label: 'acc-一个很长很长的项目名称' }]}
        selected={[]}
        onSelect={() => {}}
        ariaLabel="proj"
        header="默认工作流 状态 · 无项目"
        wrapLabels
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'proj' }));
    expect(screen.getByText('默认工作流 状态 · 无项目')).toBeTruthy();
    const label = screen.getByText('acc-一个很长很长的项目名称');
    expect(label.className).toContain('break-words');
    expect(label.className).not.toContain('truncate');
  });
});

describe('truncTitle (Multica #9617)', () => {
  it('sets the full name as the native title only while the label is clipped', () => {
    const button = document.createElement('button');
    const label = document.createElement('span');
    label.className = 'min-w-0 truncate';
    button.appendChild(label);
    Object.defineProperty(label, 'scrollWidth', { value: 300, configurable: true });
    Object.defineProperty(label, 'clientWidth', { value: 100, configurable: true });
    truncTitle('acc-very-long-project').onMouseEnter({ currentTarget: button } as never);
    expect(button.title).toBe('acc-very-long-project');
    Object.defineProperty(label, 'scrollWidth', { value: 50, configurable: true });
    truncTitle('acc-short').onMouseEnter({ currentTarget: button } as never);
    expect(button.title).toBe('');
  });
});

describe('issueStatusChoices (Multica #9389)', () => {
  const st = (key: string, position: number, category: TeamStatus['category'] = 'unstarted'): TeamStatus => ({
    id: key, key, name: key, description: '', category, color: '', icon: '', is_system: true, position, archived_at: null,
  });
  const catalog = [st('todo', 1), st('in_progress', 2, 'started'), st('qa', 3, 'started'), st('done', 4, 'done')];

  it('lists the workflow steps in the workflow order, not the global status order', () => {
    const flow = { workflow: { is_default: true } as never, statuses: [catalog[3]!, catalog[0]!, catalog[1]!] };
    expect(issueStatusChoices(flow, 'todo', catalog).map((s) => s.key)).toEqual(['done', 'todo', 'in_progress']);
  });

  it('keeps the current status at the end when the workflow does not list it', () => {
    const flow = { workflow: { is_default: true } as never, statuses: [catalog[0]!, catalog[1]!] };
    expect(issueStatusChoices(flow, 'qa', catalog).map((s) => s.key)).toEqual(['todo', 'in_progress', 'qa']);
  });

  it('without a workflow lists every status grouped by category', () => {
    const flow = { workflow: null, statuses: [] };
    expect(issueStatusChoices(flow, 'todo', catalog).map((s) => s.key)).toEqual(['todo', 'in_progress', 'qa', 'done']);
  });
});
