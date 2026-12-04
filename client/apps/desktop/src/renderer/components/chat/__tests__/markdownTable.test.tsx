// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../ChatSessionFileContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ChatSessionFileContext')>()),
  useChatSessionFile: () => ({ sessionId: 's1', workingDir: '', origin: { kind: 'local' } }),
}));

import { MarkdownRenderer } from '../MarkdownRenderer';
import { sortRowIndexes, tableToCsv, tableToMarkdown } from '../MarkdownTable';

const TABLE = '| name | n |\n| --- | --- |\n| b | 10 |\n| a | 9 |\n| c |  |\n| d | 2 |\n';

describe('table helpers', () => {
  const rows = [['b', '10'], ['a', '9'], ['c', ''], ['d', '2']];
  it('sorts numerically, keeps empty cells last in both directions', () => {
    expect(sortRowIndexes(rows, { column: 1, dir: 'asc' })).toEqual([3, 1, 0, 2]);
    expect(sortRowIndexes(rows, { column: 1, dir: 'desc' })).toEqual([0, 1, 3, 2]);
    expect(sortRowIndexes(rows, null)).toEqual([0, 1, 2, 3]);
  });
  it('exports csv and markdown with escaping', () => {
    expect(tableToCsv(['a', 'b'], [['x,y', 'say "hi"']])).toBe('a,b\n"x,y","say ""hi"""');
    expect(tableToMarkdown(['a', 'b'], [['x|y', '1']])).toBe('| a | b |\n| --- | --- |\n| x\\|y | 1 |');
  });
});

describe('expanded table', () => {
  it('opens from the table toolbar, sorts by header and filters rows', () => {
    render(<MarkdownRenderer workingDir="" content={TABLE} />);
    fireEvent.click(screen.getByLabelText('chat.markdownTable.expand'));
    const dialog = screen.getByRole('dialog');
    const names = () => within(dialog).getAllByRole('row').slice(1).map((r) => r.children[1].textContent);
    expect(names()).toEqual(['b', 'a', 'c', 'd']);
    fireEvent.click(within(dialog).getByText('n'));
    expect(names()).toEqual(['d', 'a', 'b', 'c']);
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'A' } });
    expect(names()).toEqual(['a']);
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'zzz' } });
    expect(within(dialog).getByText('chat.markdownTable.noMatches')).toBeTruthy();
    fireEvent.click(within(dialog).getByLabelText('chat.markdownTable.close'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
