// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import { LoadFailed, SkeletonRows } from '../components/LoadStates';

afterEach(cleanup);

it('骨架行带「加载中」状态，画指定行数', () => {
  render(<SkeletonRows rows={3} />);
  expect(screen.getByRole('status', { name: 'state.loading' }).children).toHaveLength(3);
});

it('加载失败：默认文案 + 点「重试」回调', () => {
  const onRetry = vi.fn();
  render(<LoadFailed onRetry={onRetry} />);
  expect(screen.getByRole('alert').textContent).toContain('state.loadFailed');
  fireEvent.click(screen.getByRole('button', { name: 'state.retry' }));
  expect(onRetry).toHaveBeenCalledOnce();
});

it('带标题和额外按钮：标题、原因、重试、返回都在；没给 onRetry 就没有重试', () => {
  render(
    <LoadFailed title="未找到" message="可能已被删除">
      <button type="button">返回列表</button>
    </LoadFailed>,
  );
  expect(screen.getByText('未找到')).toBeTruthy();
  expect(screen.getByText('可能已被删除')).toBeTruthy();
  expect(screen.getByRole('button', { name: '返回列表' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'state.retry' })).toBeNull();
});
