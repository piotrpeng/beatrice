// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const catalog = vi.hoisted(() => ({
  spaceId: 's1',
  labels: [{ id: 'l1', name: 'bug', color: '#ef4444' }],
  refresh: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k), i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../issues/catalog', () => ({ useIssueCatalog: () => catalog }));

import { toast } from '@/lib/toast';
import { LabelPicker } from '../issues/pickers';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function search(text: string) {
  const box = screen.getByPlaceholderText('picker.search');
  fireEvent.change(box, { target: { value: text } });
  return box;
}

describe('LabelPicker 现建标签', () => {
  it('回车就建并选上；连按回车只建一次', async () => {
    let done: (v: unknown) => void = () => {};
    api.post.mockReturnValue(new Promise((r) => (done = r)));
    const onChange = vi.fn();
    render(<LabelPicker value={['l1']} onChange={onChange} defaultOpen />);
    const box = search('urgent');
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][0]).toBe('/team/v1/spaces/s1/labels');
    expect(api.post.mock.calls[0][1]).toMatchObject({ name: 'urgent' });
    done({ id: 'l2', name: 'urgent', color: '#000' });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(['l1', 'l2']));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('同名标签已存在不建；建失败弹错误提示，之后还能再建', async () => {
    api.post.mockRejectedValueOnce(new Error('boom'));
    const onChange = vi.fn();
    render(<LabelPicker value={[]} onChange={onChange} defaultOpen />);
    fireEvent.keyDown(search('BUG'), { key: 'Enter' });
    expect(api.post).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledWith(['l1']); // 回车选中已有的 bug，不新建
    onChange.mockClear();
    const box = search('urgent');
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onChange).not.toHaveBeenCalled();
    api.post.mockResolvedValueOnce({ id: 'l2', name: 'urgent', color: '#000' });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(['l2']));
  });
});
