// @vitest-environment jsdom
import { useMemo, type ReactNode } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FeatureSidebarSlotProvider, useRegisterSidebarUpper } from '@/features/feature-context';
import type { SidebarPeekState } from '@/hooks/useSidebarPeek';
import { Sidebar } from '../Sidebar';

vi.mock('@/lib/secondaryWindow', () => ({ isSecondaryWindow: () => false }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/cc-agent/sidebar/conversationSearchContext', () => ({
  ConversationSearchProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../SidebarTopNav', () => ({ SidebarTopNav: () => null }));
vi.mock('../UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../UserInfoSection', () => ({ UserInfoSection: () => null }));
vi.mock('../SidebarQuotaEntry', () => ({ SidebarQuotaEntry: () => <div data-testid="sidebar-quota-entry" /> }));

function RegisterUpper() {
  const upper = useMemo(() => <div />, []);
  useRegisterSidebarUpper(upper);
  return null;
}

function Harness({ isCollapsed, isRail = false, peekState = null }: { isCollapsed: boolean; isRail?: boolean; peekState?: SidebarPeekState | null }) {
  return (
    <FeatureSidebarSlotProvider isCollapsed={peekState != null ? false : isCollapsed || isRail}>
      <RegisterUpper />
      <Sidebar isCollapsed={isCollapsed} isRail={isRail} peekState={peekState} />
    </FeatureSidebarSlotProvider>
  );
}

// 产品模式默认开（isAwbProductModeEnabled 未设环境变量时为真）：账号额度入口挂在侧栏底部，
// 与当前页面（新建任务页、团队空间页等）无关；只有收起、rail 时不露出。
describe('侧栏底部的账号额度入口挂载', () => {
  it('展开的侧栏底部有额度入口，新建任务页和团队空间页同一个侧栏', () => {
    render(<Harness isCollapsed={false} />);
    expect(screen.getByTestId('sidebar-quota-entry')).toBeTruthy();
  });

  it('rail 和收起态不露出额度入口，抽屉预览时露出', () => {
    const view = render(<Harness isCollapsed isRail />);
    expect(screen.queryByTestId('sidebar-quota-entry')).toBeNull();
    view.unmount();

    const collapsed = render(<Harness isCollapsed />);
    expect(screen.queryByTestId('sidebar-quota-entry')).toBeNull();
    collapsed.unmount();

    render(<Harness isCollapsed peekState="peeking" />);
    expect(screen.getByTestId('sidebar-quota-entry')).toBeTruthy();
  });
});
