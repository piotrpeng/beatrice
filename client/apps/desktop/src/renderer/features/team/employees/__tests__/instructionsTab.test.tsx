// @vitest-environment jsdom
// 员工「指令」页：服务端保存时会去掉首尾空白，保存后不能一直显示「有未保存修改」
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/settings/AwbRemoteHostsSection', () => ({ AwbRemoteHostsSection: () => null }));

import { InstructionsTab } from '../EmployeeTabs';
import type { TeamEmployee } from '../types';

afterEach(cleanup);

describe('InstructionsTab', () => {
  it('只读时保留页标题和指令正文，不提供保存入口', () => {
    const employee = { id: 'e1', instructions: '只审不改', can_manage: false } as TeamEmployee;
    render(<InstructionsTab employee={employee} onSaved={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'form.instructions' })).toBeTruthy();
    expect(screen.getByText('只审不改')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
  });

  it('末尾带空行的指令保存后不再算「有未保存修改」', async () => {
    const emp = { id: 'e1', instructions: '旧指令', can_manage: true } as TeamEmployee;
    api.patch.mockImplementation(async (_path: string, body: { instructions: string }) => ({ ...emp, instructions: body.instructions.trim() }));
    const dirty: boolean[] = [];
    let current = emp;
    const view = render(<InstructionsTab employee={current} onSaved={(e) => (current = e)} onDirtyChange={(d) => dirty.push(d)} />);
    fireEvent.change(screen.getByLabelText('form.instructions', { selector: 'textarea' }), { target: { value: '新指令\n\n' } });
    await waitFor(() => expect(dirty.at(-1)).toBe(true));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /action.save|save/ }));
    });
    await waitFor(() => expect(current.instructions).toBe('新指令'));
    view.rerender(<InstructionsTab employee={current} onSaved={(e) => (current = e)} onDirtyChange={(d) => dirty.push(d)} />);
    await waitFor(() => expect(dirty.at(-1)).toBe(false));
  });
});
