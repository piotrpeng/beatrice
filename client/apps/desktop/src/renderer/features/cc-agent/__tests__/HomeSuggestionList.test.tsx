// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeSuggestionList } from '../HomeSuggestionList';
import { HOME_SUGGESTION_CATALOG, HOME_SUGGESTION_IDS } from '../homeSuggestions';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const rowIds = () =>
  screen
    .getAllByTestId(/^home-suggestion-/)
    .map((row) => row.getAttribute('data-testid')!.replace('home-suggestion-', ''));

describe('HomeSuggestionList', () => {
  it.each([false, true])(
    'shows distinct categories and reaches every topic through shuffle (narrow=%s)',
    (narrow) => {
      const onSelect = vi.fn();
      render(<HomeSuggestionList narrow={narrow} onSelect={onSelect} />);
      const seen = new Set<string>();
      let previousIds: string[] = [];
      for (let index = 0; index < HOME_SUGGESTION_IDS.length; index++) {
        const ids = rowIds();
        expect(ids).toHaveLength(narrow ? 2 : 4);
        expect(ids.some((id) => previousIds.includes(id))).toBe(false);
        previousIds = ids;
        ids.forEach((id) => seen.add(id));
        const categories = ids.map(
          (id) => HOME_SUGGESTION_CATALOG.find((entry) => entry.id === id)!.category,
        );
        expect(new Set(categories).size).toBe(ids.length);
        fireEvent.click(screen.getByTestId(`home-suggestion-${ids[0]}`));
        expect(onSelect).toHaveBeenLastCalledWith(ids[0]);
        fireEvent.click(screen.getByTestId('home-suggestions-shuffle'));
      }
      expect(seen).toEqual(new Set(HOME_SUGGESTION_IDS));
    },
  );

  it('keeps the visible batch stable through rerenders and width changes', () => {
    const onSelect = vi.fn();
    const { rerender } = render(<HomeSuggestionList narrow={false} onSelect={onSelect} />);
    const wide = rowIds();
    rerender(<HomeSuggestionList narrow={false} onSelect={vi.fn()} />);
    expect(rowIds()).toEqual(wide);
    rerender(<HomeSuggestionList narrow onSelect={onSelect} />);
    expect(rowIds()).toEqual(wide.slice(0, 2));
    rerender(<HomeSuggestionList narrow={false} onSelect={onSelect} />);
    expect(rowIds()).toEqual(wide);
  });

  it('previews only the hovered prompt and clears it on leave, click and unmount', () => {
    const onSelect = vi.fn();
    const onPreviewChange = vi.fn();
    const { unmount } = render(
      <HomeSuggestionList narrow={false} onSelect={onSelect} onPreviewChange={onPreviewChange} />,
    );
    const [id] = rowIds();
    const row = screen.getByTestId(`home-suggestion-${id}`);

    fireEvent.mouseEnter(row);
    expect(onPreviewChange).toHaveBeenLastCalledWith(`newChat.homeSuggestions.${id}.prompt`);
    fireEvent.mouseLeave(row);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);

    fireEvent.mouseEnter(row);
    fireEvent.click(row);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
    expect(onSelect).toHaveBeenCalledWith(id);

    fireEvent.mouseEnter(row);
    onPreviewChange.mockClear();
    unmount();
    expect(onPreviewChange).toHaveBeenCalledWith(null);
  });

  it('clears the preview when the window narrows past the hovered row', () => {
    const onPreviewChange = vi.fn();
    const { rerender } = render(
      <HomeSuggestionList narrow={false} onSelect={vi.fn()} onPreviewChange={onPreviewChange} />,
    );
    fireEvent.mouseEnter(screen.getByTestId(`home-suggestion-${rowIds()[3]}`));
    onPreviewChange.mockClear();
    rerender(<HomeSuggestionList narrow onSelect={vi.fn()} onPreviewChange={onPreviewChange} />);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
  });

  it('exposes each full prompt to assistive technology as the row description', () => {
    render(<HomeSuggestionList narrow={false} onSelect={vi.fn()} />);
    const [id] = rowIds();
    const row = screen.getByTestId(`home-suggestion-${id}`);
    const description = document.getElementById(row.getAttribute('aria-describedby')!);
    expect(description?.textContent).toBe(`newChat.homeSuggestions.${id}.prompt`);
    expect(row.contains(description)).toBe(false);
  });

  it('stays hidden after "don\'t show again"', () => {
    const { unmount } = render(<HomeSuggestionList narrow={false} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByTestId('home-suggestions-dismiss'));
    expect(screen.queryByTestId('home-suggestions')).toBeNull();
    unmount();
    render(<HomeSuggestionList narrow={false} onSelect={vi.fn()} />);
    expect(screen.queryByTestId('home-suggestions')).toBeNull();
  });
});
