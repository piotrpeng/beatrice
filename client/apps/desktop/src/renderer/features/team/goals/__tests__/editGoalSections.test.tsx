// @vitest-environment jsdom
// 改五段的弹窗：目标在推进中会不停刷新，正在改的内容不能被刷新冲掉
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { EditGoalSectionsDialog } from '../GoalSections';
import type { TeamGoal } from '../model';

afterEach(cleanup);

const goal = (extra: Partial<TeamGoal> = {}) =>
  ({ id: 'g1', title: 'Ship', description: '', scope: '', constraints: '', done_when: 'pytest exits 0', stop_if: '',
     used_tokens: 10, ...extra }) as unknown as TeamGoal;

describe('EditGoalSectionsDialog', () => {
  it('目标刷新（用量变了、换了新对象）时不重置正在改的达成条件', () => {
    const view = render(<EditGoalSectionsDialog goal={goal()} open onOpenChange={() => {}} onSaved={() => {}} />);
    const box = () => screen.getByLabelText('section.done_when') as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: 'pytest exits 0\nREADME 写好' } });
    view.rerender(<EditGoalSectionsDialog goal={goal({ used_tokens: 99 } as Partial<TeamGoal>)} open onOpenChange={() => {}} onSaved={() => {}} />);
    expect(box().value).toBe('pytest exits 0\nREADME 写好');
  });
});
