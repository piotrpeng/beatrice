// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Tip } from '../tooltip';

afterEach(cleanup);

// forceOpen 直接展开提示框，省掉悬停等待
describe('Tip', () => {
  it('不传新参数时只显示文字，不多出快捷键或禁用原因', () => {
    render(
      <Tip text="新建" forceOpen>
        <button type="button">新建</button>
      </Tip>,
    );
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('新建');
    expect(tip.querySelector('kbd')).toBeNull();
  });

  it('shortcut 跟在文字后面', () => {
    render(
      <Tip text="新建任务" shortcut={<kbd>C</kbd>} forceOpen>
        <button type="button">新建</button>
      </Tip>,
    );
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('新建任务C');
    expect(tip.querySelector('kbd')?.textContent).toBe('C');
  });

  it('disabledReason 代替文字和快捷键显示', () => {
    render(
      <Tip text="发送" shortcut={<kbd>⌘↵</kbd>} disabledReason="附件上传完才能发送" forceOpen>
        <button type="button" disabled>
          发送
        </button>
      </Tip>,
    );
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('附件上传完才能发送');
    expect(tip.querySelector('kbd')).toBeNull();
  });

  it('只有禁用原因时（文字为空）也显示原因', () => {
    render(
      <Tip text={null} disabledReason="对话已归档，只读。" forceOpen>
        <button type="button" disabled>
          发送
        </button>
      </Tip>,
    );
    expect(screen.getByRole('tooltip').textContent).toBe('对话已归档，只读。');
  });

  it('禁用原因为空、文字也为空时不挂提示，按钮原样渲染', () => {
    render(
      <Tip text={null} disabledReason={undefined}>
        <button type="button">发送</button>
      </Tip>,
    );
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByRole('button', { name: '发送' })).toBeTruthy();
  });
});
