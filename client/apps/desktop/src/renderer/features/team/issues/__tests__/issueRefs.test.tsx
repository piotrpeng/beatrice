// @vitest-environment jsdom
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));

const get = vi.fn();
vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  teamApi: { get: (...a: unknown[]) => get(...a) },
}));

import { SpaceCatalogProvider } from '../catalog';
import {
  dropEchoedTitles,
  findIssueIdentifiers,
  linkIssueIdentifiers,
  linkKnownIssueIdentifiers,
  linkTeamRefs,
  resetIssueRefCacheForTest,
  spacesByUniquePrefix,
  useIssueRefRevision,
} from '../issueRefs';
import { TeamMarkdown } from '../mentions';

const ids = (t: string) => findIssueIdentifiers(t).map((c) => c.identifier);

describe('findIssueIdentifiers', () => {
  it('finds bare identifiers, including at a sentence end', () => {
    expect(ids('见 ABC-12，还有 XY2-7. 以及(ABC-3)')).toEqual(['ABC-12', 'XY2-7', 'ABC-3']);
  });

  it('skips code fences, inline code, links, urls, filenames and paths', () => {
    expect(ids('```\nABC-1\n```\n`ABC-2` [ABC-3](https://x.io) https://x.io/ABC-4 ABC-5.ts FOO-6/bar foo/BAR-7 abc-8 [ABC-9](mention://issue/u1)')).toEqual([]);
    expect(ids('~~~\nABC-1\n\nABC-2')).toEqual([]);
    expect(ids('```\nABC-1\n```\nABC-2')).toEqual(['ABC-2']);
  });

  it('replaces only resolved identifiers', () => {
    expect(linkIssueIdentifiers('ABC-1 and ABC-2 and `ABC-1`', new Map([['ABC-1', 'u1']]))).toBe(
      '[ABC-1](mention://issue/u1) and ABC-2 and `ABC-1`',
    );
  });
});

describe('TeamMarkdown bare identifiers', () => {
  beforeEach(() => {
    get.mockReset();
    resetIssueRefCacheForTest();
  });

  const view = (content: string) =>
    render(
      <MemoryRouter initialEntries={['/team/s1/issues']}>
        <Routes>
          <Route path="/team/:spaceId/*" element={<SpaceCatalogProvider><TeamMarkdown content={content} /></SpaceCatalogProvider>} />
        </Routes>
      </MemoryRouter>,
    );

  it('turns a resolvable identifier into an issue chip and caches the lookup', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/spaces/s1/issues?q=')) return { issues: [{ id: 'u1', identifier: 'ABC-12' }] };
      return { id: 'u1', identifier: 'ABC-12', title: 'T', status: 'todo' };
    });
    const first = view('见 ABC-12 和 ABC-99');
    await waitFor(() => expect(document.querySelector('[data-mention="issue"]')).toBeTruthy());
    expect(document.body.textContent).toContain('ABC-99');
    expect(document.querySelectorAll('[data-mention="issue"]').length).toBe(1);
    first.unmount();
    const lookups = () => get.mock.calls.filter(([p]) => String(p).includes('/issues?q=')).length;
    const before = lookups();
    view('又见 ABC-12');
    await waitFor(() => expect(document.querySelector('[data-mention="issue"]')).toBeTruthy());
    expect(lookups()).toBe(before);
  });
});

describe('spacesByUniquePrefix', () => {
  it('drops a prefix used by two spaces and empty prefixes', () => {
    const map = spacesByUniquePrefix([
      { id: 's1', issue_prefix: 'ABC' },
      { id: 's2', issue_prefix: 'DUP' },
      { id: 's3', issue_prefix: 'DUP' },
      { id: 's4', issue_prefix: '' },
    ]);
    expect([...map]).toEqual([['ABC', 's1']]);
  });
});

describe('linkKnownIssueIdentifiers in render (team chat replies)', () => {
  beforeEach(() => {
    get.mockReset();
    resetIssueRefCacheForTest();
  });

  function Reply({ content }: { content: string }) {
    useIssueRefRevision();
    return <div data-testid="reply">{linkKnownIssueIdentifiers(content, () => 's1')}</div>;
  }

  it('looks up once and re-renders with the mention when the lookup lands', async () => {
    get.mockResolvedValue({ issues: [{ id: 'u1', identifier: 'ABC-12' }] });
    const { getByTestId, rerender } = render(<Reply content="见 ABC-12" />);
    expect(getByTestId('reply').textContent).toBe('见 ABC-12');
    await waitFor(() => expect(getByTestId('reply').textContent).toBe('见 [ABC-12](mention://issue/u1)'));
    rerender(<Reply content="又见 ABC-12" />);
    expect(getByTestId('reply').textContent).toBe('又见 [ABC-12](mention://issue/u1)');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('leaves identifiers alone when no space is known for them', () => {
    expect(linkKnownIssueIdentifiers('见 ABC-12', () => undefined)).toBe('见 ABC-12');
    expect(get).not.toHaveBeenCalled();
  });
});

describe('dropEchoedTitles', () => {
  const L = '[DEMO-5](mention://issue/u1)';
  const G = '[目标](mention://goal/g1)';
  const titles: Record<string, string> = { 'issue:u1': '修按钮', 'goal:g1': '11 月底上线' };
  const drop = (text: string) => dropEchoedTitles(text, (kind, id) => titles[`${kind}:${id}`]);

  it.each([
    [`${L}：修按钮`, L],
    [`| ${L} 修按钮 | 紧急 |`, `| ${L} | 紧急 |`],
    [`${L} - 修按钮。`, `${L}。`],
    [`${L} — 「修按钮」`, L],
    [`${L}（修按钮）`, L],
    [`${L} **修按钮**`, L],
    [`修按钮（${L}）还没修`, `${L}还没修`],
    [`- 修按钮：${L}`, `- ${L}`],
    [`关联 ${G}「11 月底上线」目标`, `关联 ${G}目标`],
  ])('removes the echoed title: %s', (input, expected) => {
    expect(drop(input)).toBe(expected);
  });

  it.each([
    `${L} 修按钮的方案`,
    `${L}：修复按钮`,
    `| 修按钮 | ${L} |`,
    `先修按钮（${L}）`,
    `[X](mention://issue/unknown)：修按钮`,
    '修按钮，没有引用',
  ])('leaves other wording alone: %s', (input) => {
    expect(drop(input)).toBe(input);
  });
});

describe('solo 回复的裸编号按前缀找空间（桌面用例搬入）', () => {
  beforeEach(() => {
    get.mockReset();
    resetIssueRefCacheForTest();
  });

  it('前缀只属于一个空间的编号变成任务提及；前缀被两个空间共用的原样，且不去查', async () => {
    get.mockResolvedValue({ issues: [{ id: 'u1', identifier: 'ABC-12' }] });
    const byPrefix = spacesByUniquePrefix([
      { id: 's1', issue_prefix: 'ABC' },
      { id: 's2', issue_prefix: 'DUP' },
      { id: 's3', issue_prefix: 'DUP' },
    ]);
    const spaceOf = (identifier: string) => byPrefix.get(identifier.slice(0, identifier.lastIndexOf('-')));
    linkTeamRefs('见 ABC-12 和 DUP-3', spaceOf);
    await waitFor(() => expect(linkTeamRefs('见 ABC-12 和 DUP-3', spaceOf)).toBe('见 [ABC-12](mention://issue/u1) 和 DUP-3'));
    expect(get.mock.calls.some(([p]) => String(p).includes('DUP'))).toBe(false);
  });
});
