// AWB 隐藏清单：D-20。逐项对照 docs/guides/AWB-隐藏清单.md 里「设置页」「其它入口」两张表，
// 抽样覆盖每个分区（不是清单里每一行都单独断言，那样一改文案全红；抽样按「这个分区藏没藏」判）。
import assert from 'node:assert/strict';
import { acc, after, app, detach, ensureLoggedIn, go, test } from './desktop.mjs';

after(detach);

async function bodyText(page) {
  return page.locator('body').innerText();
}

test(acc.case('D-20', '产品模式下 AWB 隐藏清单列出的入口都看不到'), async () => {
  const { page } = await app();
  try {
    // 设置 · 通用：协同 / Agent 资源占用 / Git 安全保存点 / 实验性功能 整节不渲染。
    await go(page, '#/settings?tab=general');
    await page.waitForTimeout(500);
    let text = await bodyText(page);
    for (const hidden of ['协同模式', 'Agent 资源占用', 'Git 安全保存点', '实验性功能', '保持电脑唤醒']) {
      assert.equal(text.includes(hidden), false, `设置·通用 不应出现「${hidden}」`);
    }

    // 设置 tab 列表本身：IM 机器人 / 语音输入不在 tab 里。
    const tabNames = await page.locator('button').evaluateAll((els) => els.map((e) => e.textContent?.trim()));
    for (const hidden of ['IM 机器人', '语音输入', '灵动岛']) {
      assert.equal(tabNames.includes(hidden), false, `设置 tab 列表不应有「${hidden}」`);
    }

    // 设置 · 个性化：智能通讯录 / 默认终端 shell 不渲染。
    await go(page, '#/settings?tab=personalization');
    await page.waitForTimeout(500);
    text = await bodyText(page);
    for (const hidden of ['智能通讯录', '默认终端']) {
      assert.equal(text.includes(hidden), false, `设置·个性化 不应出现「${hidden}」`);
    }

    // 设置 · 关于：使用统计开关 / 服务条款、隐私协议与社交渠道不渲染。
    await go(page, '#/settings?tab=about');
    await page.waitForTimeout(500);
    text = await bodyText(page);
    for (const hidden of ['使用统计', '服务条款', '隐私协议']) {
      assert.equal(text.includes(hidden), false, `设置·关于 不应出现「${hidden}」`);
    }

    // 设置 · 远程连接：显示的是 Server 上的 SSH 主机管理，不是本机 ~/.ssh 的「我的设备」。
    await go(page, '#/settings?tab=remote-control');
    await page.waitForTimeout(500);
    text = await bodyText(page);
    assert.equal(text.includes('我的设备'), false, '设置·远程连接 不应出现本机 device-link 的「我的设备」');

    // 设置 · 工具（内置插件）：飞书机器人 / 个人微信 / Slack 不在列表，SSH 可开关。
    // 用整段文字精确匹配而不是子串——右下角悬浮的帮助助手回答里恰好提到过"连接...Slack..."
    // 这类产品介绍文案，子串匹配会把它误判成插件列表里真的有 Slack。
    await go(page, '#/settings?tab=builtin-tools');
    await page.waitForTimeout(500);
    for (const hidden of ['飞书机器人', 'Personal WeChat', 'Slack']) {
      assert.equal(
        await page.getByText(hidden, { exact: true }).count(),
        0,
        `设置·工具 插件列表不应出现「${hidden}」`,
      );
    }
    await page.getByRole('switch', { name: '切换 SSH 远程命令 工具', exact: true }).waitFor();

    // 新建草稿页：麦克风按钮不在输入框里；「连接供应商」引导条不出现。
    await go(page, '#/cc-agent/new');
    await page.waitForTimeout(500);
    const micButton = page.getByRole('button', { name: /麦克风|语音输入/ });
    assert.equal(await micButton.count(), 0, '会话输入框不应有麦克风 / 语音输入按钮');
    text = await bodyText(page);
    assert.equal(text.includes('连接供应商'), false, '新建对话首屏不应出现连接供应商引导');
  } finally {
    await ensureLoggedIn(page);
  }
});
