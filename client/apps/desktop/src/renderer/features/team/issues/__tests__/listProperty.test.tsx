// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { value?: string }) => (o?.value ? `${k}:${o.value}` : k), i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], actorName: () => '' }),
}));

import { propertyText } from '../../issue-views/display';
import { PropertyEditor } from '../pickers';
import type { TeamProperty } from '../types';

afterEach(cleanup);

const prop = (type: 'multi_text' | 'multi_url'): TeamProperty =>
  ({ id: 'p1', space_id: 's1', name: 'Refs', type, description: '', config: {}, position: 1, archived_at: null }) as TeamProperty;

function open(type: 'multi_text' | 'multi_url', value: unknown, onChange = vi.fn()) {
  render(<PropertyEditor property={prop(type)} value={value} onChange={onChange} />);
  fireEvent.click(screen.getAllByRole('button', { name: 'Refs' })[0]);
  return onChange;
}

describe('multi_text / multi_url property editor', () => {
  it('appends a trimmed entry on Enter and writes the whole list', () => {
    const onChange = open('multi_text', ['a']);
    const input = screen.getByRole('textbox', { name: 'Refs' });
    fireEvent.change(input, { target: { value: '  b  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['a', 'b']);
  });

  it('ignores a duplicate and removes entries; removing the last one clears the value', () => {
    const onChange = open('multi_text', ['a', 'b']);
    const input = screen.getByRole('textbox', { name: 'Refs' });
    fireEvent.change(input, { target: { value: 'a' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'property.removeItem:a' }));
    expect(onChange).toHaveBeenLastCalledWith(['b']);
    cleanup();
    const single = open('multi_text', ['only']);
    fireEvent.click(screen.getByRole('button', { name: 'property.removeItem:only' }));
    expect(single).toHaveBeenCalledWith(null);
  });

  it('refuses a link without http(s):// and shows why, then accepts a valid one', () => {
    const onChange = open('multi_url', []);
    const input = screen.getByRole('textbox', { name: 'Refs' });
    fireEvent.change(input, { target: { value: 'example.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('property.urlScheme');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'https://example.com' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['https://example.com']);
  });

  it('prints lists comma separated in views', () => {
    expect(propertyText(prop('multi_url'), ['https://a.com', 'https://b.com'], () => '')).toBe('https://a.com, https://b.com');
    expect(propertyText(prop('multi_text'), [], () => '')).toBe('');
  });
});
