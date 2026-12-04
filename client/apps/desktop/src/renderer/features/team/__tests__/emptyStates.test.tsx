// @vitest-environment jsdom
// 空状态统一：首次空的说明一句、筛选 / 搜索无结果只给清除按钮（永不给创建）；团队提示带快捷键、禁用时说原因。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FolderKanban } from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { EmptyState, NoMatches } from '../inbox/EmptyState';
import { TeamTip } from '../components/TeamTip';

afterEach(cleanup);

describe('EmptyState', () => {
  it('首次空：标题下面有一句说明', () => {
    render(<EmptyState icon={FolderKanban} title="还没有项目" hint="把相关的任务归到一个项目里" />);
    expect(screen.getByRole('heading', { name: '还没有项目' })).toBeTruthy();
    expect(screen.getByText('把相关的任务归到一个项目里')).toBeTruthy();
  });

  it('不传说明时不多出一段字', () => {
    const { container } = render(<EmptyState icon={FolderKanban} title="还没有项目" />);
    expect(container.querySelector('p')).toBeNull();
  });
});

describe('NoMatches', () => {
  it('筛选和搜索都在生效：按钮写「清除筛选和搜索」，点了调 onReset', () => {
    const onReset = vi.fn();
    render(<NoMatches title="没有匹配的项目" hasFilters hasSearch onReset={onReset} />);
    expect(screen.getByRole('heading', { name: '没有匹配的项目' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'list.clearFiltersAndSearch' }));
    expect(onReset).toHaveBeenCalledOnce();
  });

  it('只有搜索：写「清除搜索」', () => {
    render(<NoMatches title="x" hasSearch onReset={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'list.clearSearch' })).toBeTruthy();
  });

  it('只有筛选：写「清除筛选」', () => {
    render(<NoMatches title="x" hasFilters onReset={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'list.clearFilters' })).toBeTruthy();
  });

  it('什么都没生效：不出按钮，也不出「新建」', () => {
    render(<NoMatches title="x" onReset={vi.fn()} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('没有 onReset 时不出按钮', () => {
    render(<NoMatches title="x" hasFilters />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('说明原样显示（如「没有数字员工匹配 …」）', () => {
    render(<NoMatches title="无匹配项" hint="没有数字员工匹配“acc-x”。" hasSearch onReset={vi.fn()} />);
    expect(screen.getByText('没有数字员工匹配“acc-x”。')).toBeTruthy();
  });
});

describe('TeamTip 快捷键与禁用原因', () => {
  it('keys 跟在文字后面显示键帽', () => {
    render(
      <TeamTip text="新建任务" keys="C" forceOpen>
        <button type="button">新建</button>
      </TeamTip>,
    );
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('新建任务C');
    expect(tip.querySelector('kbd')?.textContent).toBe('C');
  });

  it('不传 keys 时只有文字', () => {
    render(
      <TeamTip text="新建任务" forceOpen>
        <button type="button">新建</button>
      </TeamTip>,
    );
    expect(screen.getByRole('tooltip').querySelector('kbd')).toBeNull();
  });

  it('disabledReason 传了就代替文字', () => {
    render(
      <TeamTip text="发送" disabledReason="附件上传完才能发送" forceOpen>
        <button type="button" disabled>
          发送
        </button>
      </TeamTip>,
    );
    expect(screen.getByRole('tooltip').textContent).toBe('附件上传完才能发送');
  });
});
