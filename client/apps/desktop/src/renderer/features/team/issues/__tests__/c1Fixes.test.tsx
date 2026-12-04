// @vitest-environment jsdom
// 小修复的最小用例：批量上传单个失败、提及卡片缓存不留失败、阶段输入框失焦提交、任务置顶的守卫。
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { upload, get, post, del, pins, patchPins, refreshPins } = vi.hoisted(() => ({
  upload: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
  pins: { data: undefined as unknown[] | undefined },
  patchPins: vi.fn(),
  refreshPins: vi.fn(async () => {}),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { upload, get, post, del, patch: vi.fn(), put: vi.fn() } }));
vi.mock('../../query/pins', () => ({ usePinList: () => pins, patchPins, refreshPins }));

import { TeamApiError } from '../../api';
import { teamQueryClient } from '../../query/client';
import { issueDetailOptions } from '../../query/issueDetail';
import { uploadFiles } from '../attachments';
import { useIssuePin } from '../IssueActionsMenu';
import { StageField } from '../pickers';

beforeEach(() => {
  for (const m of [upload, get, post, del, patchPins, refreshPins]) m.mockReset();
  teamQueryClient.clear();
  pins.data = undefined;
});
afterEach(cleanup);

describe('uploadFiles', () => {
  const files = ['a', 'b', 'c'].map((n) => new File([n], `${n}.txt`, { type: 'text/plain' }));

  it('with onFail one failure is reported and the others still come back', async () => {
    upload.mockImplementation(async (_s: string, body: { filename: string }) => {
      if (body.filename === 'b.txt') throw new Error('boom');
      return { id: body.filename };
    });
    const failed: string[] = [];
    const out = await uploadFiles('s1', files, (f) => failed.push(f.name));
    expect(out.map((b) => b.id)).toEqual(['a.txt', 'c.txt']);
    expect(failed).toEqual(['b.txt']);
  });

  it('without onFail the first failure throws', async () => {
    upload.mockRejectedValue(new Error('boom'));
    await expect(uploadFiles('s1', files)).rejects.toThrow('boom');
  });
});

describe('mention card cache', () => {
  it('does not keep a failed fetch, the next hover fetches again', async () => {
    get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ id: 'i1' });
    await expect(teamQueryClient.fetchQuery({ ...issueDetailOptions('i1'), retry: false })).rejects.toThrow('offline');
    expect(await teamQueryClient.fetchQuery(issueDetailOptions('i1'))).toEqual({ id: 'i1' });
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('StageField', () => {
  it('blur mode commits on blur / Enter only, not per keystroke', () => {
    const onChange = vi.fn();
    render(<StageField value={null} onChange={onChange} />);
    const input = screen.getByLabelText('field.stage') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '3' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledWith(3);
    onChange.mockClear();
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(4);
  });

  it('change mode commits per keystroke', () => {
    const onChange = vi.fn();
    render(<StageField value={null} onChange={onChange} commitOn="change" />);
    fireEvent.change(screen.getByLabelText('field.stage'), { target: { value: '5' } });
    expect(onChange).toHaveBeenCalledWith(5);
  });
});

describe('useIssuePin', () => {
  it('does nothing while the pin list is not loaded', async () => {
    const { result } = renderHook(() => useIssuePin('s1', 'i1'));
    expect(result.current.loaded).toBe(false);
    await act(() => result.current.toggle());
    expect(post).not.toHaveBeenCalled();
  });

  it('a second click while one request is in flight is ignored', async () => {
    pins.data = [];
    let release!: (v: unknown) => void;
    post.mockImplementation(() => new Promise((r) => (release = r)));
    const { result } = renderHook(() => useIssuePin('s1', 'i1'));
    let first!: Promise<void>;
    act(() => {
      first = result.current.toggle();
      void result.current.toggle();
    });
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => {
      release({ id: 'p1', item_type: 'issue', item_id: 'i1' });
      await first;
    });
  });

  it('team_pin_exists refreshes the pin list instead of failing', async () => {
    pins.data = [];
    post.mockRejectedValue(new TeamApiError('item already pinned', 'team_pin_exists', 409));
    const { result } = renderHook(() => useIssuePin('s1', 'i1'));
    await act(() => result.current.toggle());
    expect(refreshPins).toHaveBeenCalledWith('s1');
  });
});
