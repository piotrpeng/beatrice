// @vitest-environment jsdom
// Modified by the Kwork project.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SelectField } from '../select';

const OPTIONS = [
  { value: '', label: '选择条件' },
  { value: 'at', label: '在某个时间', group: '时间' },
  { value: 'reply', label: '有人回复', group: '协作' },
];

function Harness({ onChange, initial = '' }: { onChange: (v: string) => void; initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <SelectField
      ariaLabel="当"
      value={value}
      options={OPTIONS}
      onValueChange={(v) => {
        setValue(v);
        onChange(v);
      }}
    />
  );
}

const open = () => fireEvent.keyDown(screen.getByRole('combobox', { name: '当' }), { key: 'ArrowDown', code: 'ArrowDown' });

describe('SelectField', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView ??= () => {};
  });

  it('shows the empty-value option as the selected label and reports value "" when it is picked again', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} initial="at" />);
    expect(screen.getByRole('combobox', { name: '当' }).textContent).toContain('在某个时间');

    open();
    fireEvent.click(await screen.findByRole('option', { name: '选择条件' }));
    expect(onChange).toHaveBeenLastCalledWith('');
    expect(screen.getByRole('combobox', { name: '当' }).textContent).toContain('选择条件');
  });

  it('renders group titles as role=group labels and reports the picked value', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    open();
    const groups = await screen.findAllByRole('group');
    expect(groups.map((g) => g.getAttribute('aria-labelledby')).every(Boolean)).toBe(true);
    expect(within(groups[0]).getByText('时间')).toBeTruthy();
    expect(within(groups[1]).getByText('协作')).toBeTruthy();

    fireEvent.click(await screen.findByRole('option', { name: '有人回复' }));
    expect(onChange).toHaveBeenLastCalledWith('reply');
    expect(screen.getByRole('combobox', { name: '当' }).getAttribute('data-value')).toBe('reply');
  });

  it('shows the placeholder when value is "" and no option has an empty value', () => {
    render(
      <SelectField ariaLabel="目标" value="" placeholder="请选择" onValueChange={() => {}} options={[{ value: 'a', label: 'A' }]} />,
    );
    const trigger = screen.getByRole('combobox', { name: '目标' });
    expect(trigger.textContent).toContain('请选择');
    expect(trigger.hasAttribute('data-placeholder')).toBe(true);
  });
});
