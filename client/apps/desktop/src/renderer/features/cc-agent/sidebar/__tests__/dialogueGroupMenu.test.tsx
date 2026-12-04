// @vitest-environment jsdom
// 侧栏「对话」分组右键菜单：有「在对话中搜索」「全部归档」；已归档视图下是「全部恢复」。用真的 zh-CN 文案。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import i18n from '@/i18n';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { DialogueGroupMenu } from '../DialogueGroupMenu';

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

function menu(statusFilter: 'active' | 'archived' | 'all', onSearch = vi.fn(), onArchiveAll = vi.fn()) {
  return render(
    <DropdownMenu open>
      <DropdownMenuTrigger>open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DialogueGroupMenu statusFilter={statusFilter} onSearch={onSearch} onArchiveAll={onArchiveAll} />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
}

describe('侧栏「对话」分组右键菜单', () => {
  it('未归档视图有「在对话中搜索」和「全部归档」，点搜索只触发搜索', () => {
    const onSearch = vi.fn();
    const onArchiveAll = vi.fn();
    menu('active', onSearch, onArchiveAll);
    expect(screen.getByRole('menuitem', { name: '在对话中搜索' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '全部归档' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: '在对话中搜索' }));
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onArchiveAll).not.toHaveBeenCalled();
  });

  it('已归档视图下「全部归档」换成「全部恢复」', () => {
    menu('archived');
    expect(screen.getByRole('menuitem', { name: '在对话中搜索' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '全部恢复' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '全部归档' })).toBeNull();
  });
});
