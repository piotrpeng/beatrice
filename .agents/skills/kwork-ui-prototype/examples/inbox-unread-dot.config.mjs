// 示例：收件箱未读点和任务状态图标挨在一起，对比「现状」和「状态图标挪到第二行」两种样子。
// 复制到 C:/Temp/ui-proto/<题目>/config.mjs 再改；spaceId 换成有数据的空间（演示空间）。
const SPACE = 'tsp_6401017dcd4545c9b24dd580d3b81e39';
const inbox = {
  hash: `#/team/${SPACE}/inbox`,
  waitFor: '[data-testid="inbox-row"]',
  target: '[data-testid="inbox-list-pane"]',
  height: 345,
};

export default {
  out: 'C:/Temp/ui-proto/inbox-unread-dot',
  shots: [
    { name: 'now', ...inbox },
    {
      name: 'A',
      ...inbox,
      // 在副本上改：每行把标题行右侧的状态图标挪到第二行开头（在页面里执行，只能用参数和页面里的东西）
      mutate: (root) => {
        for (const row of root.querySelectorAll('[data-testid="inbox-row"]')) {
          const dot = row.querySelector('[data-testid="inbox-unread-dot"]');
          const trailing = [...row.querySelectorAll('span')].find((s) => s.className.includes('group-hover:invisible'));
          const line2 = row.querySelector('p');
          if (!trailing || !line2) continue;
          for (const el of [...trailing.children].filter((c) => !dot || !c.contains(dot)).reverse()) {
            el.style.marginRight = '6px';
            line2.insertBefore(el, line2.firstChild);
          }
        }
      },
    },
  ],
};
