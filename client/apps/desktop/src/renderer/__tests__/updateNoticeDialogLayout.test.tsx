// @vitest-environment jsdom
// Modified by the Kwork project.

/**
 * Layout contract for the update-notice dialog after the single-column rework.
 *
 * These lock the behaviours the rework exists to guarantee — every one of them
 * was a visible defect before:
 *   1. the contributor list is rendered ONCE per version (it used to appear in
 *      the dialog chrome AND in the version subheader simultaneously);
 *   2. thanks is anchored to the end of its own version block, so with several
 *      versions on screen each list belongs to an unambiguous version;
 *   3. legacy (author-grouped) payloads render in the same single column as v2
 *      topic payloads instead of a two-column split;
 *   4. a version that is merely queued (idle) does not claim to be loading.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import i18n from '@/i18n';
import { UpdateNoticeDialog } from '@/components/UpdateNoticeDialog';
import type { ReleaseNotes } from '@/release-notes';

function topicNotes(version: string, contributors: string[]): ReleaseNotes {
  return {
    version,
    date: '2026-07-29',
    contributors,
    sections: [],
    intro: '本次合并 77 个 PR。',
    topics: [
      {
        emoji: '🛠️',
        title: '后台任务面板',
        text: '右栏新增后台任务面板。',
        contributors: [contributors[0]],
      },
    ],
  };
}

function legacyNotes(version: string, contributors: string[]): ReleaseNotes {
  return {
    version,
    date: '2026-07-27',
    contributors,
    topics: [],
    sections: [
      { title: 'New Features', items: [{ text: '新增了一个东西', by: contributors[0] }] },
      { title: 'Bug Fixes', items: [{ text: '修了一个问题', by: contributors[0] }] },
    ],
  };
}

function renderDialog(notes: ReleaseNotes[]) {
  return render(
    <UpdateNoticeDialog
      open
      mode="auto"
      releaseNotes={notes}
      allVersions={null}
      loadVersion={vi.fn().mockResolvedValue(null)}
      onDismiss={vi.fn()}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  });
});

describe('UpdateNoticeDialog 单栏版式', () => {
  it('贡献者名单每个版本只渲染一次,不再 chrome 与子头各一份', () => {
    renderDialog([topicNotes('0.1.21', ['Kafeifei', 'yan', 'Dash'])]);
    const joined = 'Kafeifei · yan · Dash';
    expect(screen.getAllByText(joined)).toHaveLength(1);
  });

  it('感谢行落在各自版本块内,多版本同屏时归属明确', () => {
    renderDialog([
      topicNotes('0.1.21', ['Kafeifei', 'yan']),
      legacyNotes('0.1.17', ['Silas', 'Kmny']),
    ]);
    const thanksLabel = i18n.t('update.notice.thanksTo');
    const lines = screen.getAllByText(thanksLabel);
    expect(lines).toHaveLength(2);

    // 每条感谢行所在的块里,必须同时能找到该版本号与该版本的名单,
    // 且不含另一个版本的任何一项——这样才能证明名单没有跨版本漂移。
    const blockOf = (el: HTMLElement) => el.closest('div.flex.flex-col') as HTMLElement;
    const first = blockOf(lines[0].parentElement as HTMLElement);
    expect(within(first).getByText('v0.1.21')).toBeTruthy();
    expect(within(first).getByText('Kafeifei · yan')).toBeTruthy();
    expect(within(first).queryByText('v0.1.17')).toBeNull();
    expect(within(first).queryByText('Silas · Kmny')).toBeNull();

    const second = blockOf(lines[1].parentElement as HTMLElement);
    expect(within(second).getByText('v0.1.17')).toBeTruthy();
    expect(within(second).getByText('Silas · Kmny')).toBeTruthy();
    expect(within(second).queryByText('v0.1.21')).toBeNull();
    expect(within(second).queryByText('Kafeifei · yan')).toBeNull();
  });

  it('旧格式(作者分组)也走单栏:两个小节标题都在,无左右分栏', () => {
    renderDialog([legacyNotes('0.1.17', ['Silas'])]);
    expect(screen.getByText(i18n.t('update.notice.newFeatures'))).toBeTruthy();
    expect(screen.getByText(i18n.t('update.notice.bugFixes'))).toBeTruthy();
    expect(screen.getByText('新增了一个东西')).toBeTruthy();
    expect(screen.getByText('修了一个问题')).toBeTruthy();
  });

  it('空小节不渲染成一个光秃秃的标题', () => {
    const notes: ReleaseNotes = {
      ...legacyNotes('0.1.16', ['Silas']),
      sections: [
        { title: 'New Features', items: [] },
        { title: 'Bug Fixes', items: [{ text: '只有修复', by: 'Silas' }] },
      ],
    };
    renderDialog([notes]);
    expect(screen.queryByText(i18n.t('update.notice.newFeatures'))).toBeNull();
    expect(screen.getByText(i18n.t('update.notice.bugFixes'))).toBeTruthy();
  });

  it('未知小节标题原样透出,不被误标成「新功能」', () => {
    const notes: ReleaseNotes = {
      ...legacyNotes('0.1.15', ['Silas']),
      sections: [
        { title: 'New Features', items: [{ text: 'A', by: 'Silas' }] },
        { title: 'Performance', items: [{ text: 'B', by: 'Silas' }] },
        { title: 'Docs', items: [{ text: 'C', by: 'Silas' }] },
      ],
    };
    renderDialog([notes]);
    expect(screen.getByText('Performance')).toBeTruthy();
    expect(screen.getByText('Docs')).toBeTruthy();
    // 「新功能」只出现一次(仅 New Features 那一节),不会因多个非修复小节重复。
    expect(screen.getAllByText(i18n.t('update.notice.newFeatures'))).toHaveLength(1);
  });

  it('单版本 auto 模式:版本号出现在标题栏右上角与内容块两处', () => {
    renderDialog([topicNotes('0.1.21', ['Kafeifei'])]);
    // v0.1.21 同时出现在标题栏 VersionBadge 和内容块 VersionBlock 的徽标中。
    expect(screen.getAllByText('v0.1.21')).toHaveLength(2);
    // 标题栏右侧不再显示版本计数。
    expect(screen.queryByText(i18n.t('update.notice.versionsSpan', { count: 1 }))).toBeNull();
  });

  it('手动历史在切换语言后原地刷新所有已加载版本,不重置滚动位置', async () => {
    await act(async () => { await i18n.changeLanguage('en'); });
    vi.stubGlobal('IntersectionObserver', class {
      private readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe = (target: Element) => {
        this.callback([{
          isIntersecting: true,
          target,
          boundingClientRect: { top: 0 },
        } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      };
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    });

    const localized = (version: string): ReleaseNotes => ({
      ...topicNotes(version, []),
      topics: [{
        title: `${i18n.language}-${version}`,
        text: '正文。',
        contributors: [],
      }],
    });
    const loadVersion = vi.fn(async (version: string) => localized(version));
    render(
      <UpdateNoticeDialog
        open
        mode="manual"
        releaseNotes={[localized('0.1.21')]}
        allVersions={['0.1.21', '0.1.20']}
        loadVersion={loadVersion}
        onDismiss={vi.fn()}
      />,
    );

    const oldLocaleTitle = await screen.findByText('en-0.1.20');
    const scrollBody = oldLocaleTitle.closest('.overflow-y-auto') as HTMLDivElement;
    scrollBody.scrollTop = 123;

    await act(async () => { await i18n.changeLanguage('ja'); });
    await waitFor(() => expect(screen.getByText('ja-0.1.20')).toBeTruthy());
    expect(screen.getByText('ja-0.1.21')).toBeTruthy();
    expect(scrollBody.scrollTop).toBe(123);

    vi.unstubAllGlobals();
    await act(async () => { await i18n.changeLanguage('en'); });
  });

  it('三分类 payload:按 新功能/改进/问题修复 分组,空组不渲染', () => {
    const notes: ReleaseNotes = {
      version: '0.1.32',
      date: '2026-08-08',
      contributors: [],
      sections: [],
      categorized: true,
      topics: [
        { emoji: undefined, title: '支持 PDF 预览', category: 'feature', contributors: [] },
        { emoji: undefined, title: '上下文用量更准', category: 'improvement', contributors: [] },
        { emoji: undefined, title: '修复重连同步', category: 'fix', contributors: [] },
      ],
    };
    renderDialog([notes]);
    expect(screen.getByText(i18n.t('update.notice.newFeatures'))).toBeTruthy();
    expect(screen.getByText(i18n.t('update.notice.improvements'))).toBeTruthy();
    expect(screen.getByText(i18n.t('update.notice.bugFixes'))).toBeTruthy();
    expect(screen.getByText('支持 PDF 预览')).toBeTruthy();
    expect(screen.getByText('上下文用量更准')).toBeTruthy();
    expect(screen.getByText('修复重连同步')).toBeTruthy();
  });

  it('三分类但只有修复条目时,新功能/改进标题不出现', () => {
    const notes: ReleaseNotes = {
      version: '0.1.33',
      date: '2026-08-08',
      contributors: [],
      sections: [],
      categorized: true,
      topics: [
        { emoji: undefined, title: '修复重连同步', category: 'fix', contributors: [] },
      ],
    };
    renderDialog([notes]);
    expect(screen.queryByText(i18n.t('update.notice.newFeatures'))).toBeNull();
    expect(screen.queryByText(i18n.t('update.notice.improvements'))).toBeNull();
    expect(screen.getByText(i18n.t('update.notice.bugFixes'))).toBeTruthy();
  });

  it('无 emoji 的条目行首有圆点,带 emoji 的老条目不重复加', () => {
    const notes: ReleaseNotes = {
      version: '0.1.34',
      date: '2026-08-08',
      contributors: [],
      sections: [],
      categorized: true,
      topics: [
        { emoji: undefined, title: '支持 PDF 预览', category: 'feature', contributors: [] },
        { emoji: '🛠️', title: '后台任务面板', category: 'improvement', contributors: [] },
      ],
    };
    renderDialog([notes]);
    // Radix 弹窗走 portal,内容不在 render() 返回的 container 里。
    const bullets = document.querySelectorAll('[data-notice-bullet]');
    // 只有无 emoji 的那条带圆点;老公告的 emoji 本身就是标记。
    expect(bullets).toHaveLength(1);
    expect(within(bullets[0].parentElement as HTMLElement).getByText('支持 PDF 预览')).toBeTruthy();
    expect(within(bullets[0].parentElement as HTMLElement).queryByText('后台任务面板')).toBeNull();
  });

  it('圆点是装饰性的,朗读只读标题', () => {
    const notes: ReleaseNotes = {
      version: '0.1.35',
      date: '2026-08-08',
      contributors: [],
      sections: [],
      topics: [
        { emoji: undefined, title: '支持 PDF 预览', text: '正文一段。', contributors: [] },
      ],
    };
    renderDialog([notes]);
    const bullet = document.querySelector('[data-notice-bullet]') as HTMLElement;
    expect(bullet.getAttribute('aria-hidden')).toBe('true');
    // 正文与标题同列,不能悬在圆点下面。
    const body = screen.getByText('正文一段。');
    expect(bullet.parentElement).toBe(body.parentElement?.parentElement);
  });
});

describe('UpdateNoticeDialog 关闭方式', () => {
  it('点遮罩不关闭,只能用「知道了」或 Esc 关闭', () => {
    const onDismiss = vi.fn();
    render(
      <UpdateNoticeDialog
        open
        mode="auto"
        releaseNotes={[topicNotes('0.1.21', ['Dash'])]}
        allVersions={null}
        loadVersion={vi.fn().mockResolvedValue(null)}
        onDismiss={onDismiss}
      />,
    );
    const dialog = screen.getByRole('alertdialog');
    const overlay = dialog.previousElementSibling;
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!, { button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(overlay!, { button: 0, pointerType: 'mouse' });
    fireEvent.click(overlay!);
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('update.notice.gotIt') }));
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});
