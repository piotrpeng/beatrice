// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ProgressRing } from '../projects/controls';

afterEach(cleanup);

describe('ProgressRing', () => {
  it('没有任务显示「—」，有任务写完成 / 总数', () => {
    const { rerender } = render(<ProgressRing done={0} total={0} />);
    expect(screen.getByText('—')).toBeTruthy();
    rerender(<ProgressRing done={1} total={3} />);
    expect(screen.getByText('1/3')).toBeTruthy();
  });
});
