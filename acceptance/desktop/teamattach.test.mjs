// Team · 附件与 HTML 渲染（桌面）：D-660 ```html 代码块就地渲染（沙箱、脚本能跑、切源码）；D-2089 ```html 块「重新加载」。
// 不支持的类型）和交付物点开也是预览；D-2030 验交付物总览占满窗口和关闭后的焦点。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，和系统剪贴板、真拖动走同一段处理。
// 团队空间、任务、评论、附件、数字员工经控制面对外接口准备，收尾删空间（和数字员工的 AI 账号）。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];

async function api(method, path, { token = me?.token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

// 1×1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function uploadBlob(space, name, type = 'text/plain', body = Buffer.from(name)) {
  const res = await fetch(`${CP_URL}/team/v1/spaces/${space.id}/blobs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${me.token}`, 'X-Filename': name, 'Content-Type': type },
    body,
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(`上传 ${name} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result.id;
}

/** 团队空间 + 一个「整个团队空间」可调用的数字员工；收尾先删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployee() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  let emp = null;
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    if (emp) {
      await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: emp.username });
    }
  });
  emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  return { space, emp };
}

async function openChat(space, emp, title) {
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title } });
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor();
  return chat;
}

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

/**
 * 在 locator 上派发带文件的 paste / dragenter / drop。files: [{ name, type, text }]。
 * 文本粘贴给 text（没有文件），对话输入框的长文本粘贴用。
 */
function dispatchFiles(locator, kind, files, text) {
  return locator.evaluate(
    (el, { kind, files, text }) => {
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([f.text], f.name, { type: f.type }));
      if (text !== undefined) dt.setData('text/plain', text);
      const init = { bubbles: true, cancelable: true };
      el.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: dt }) : new DragEvent(kind, { ...init, dataTransfer: dt }));
    },
    { kind, files, text },
  );
}

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const commentBox = () => page.getByRole('textbox', { name: /^写评论/ });
const composer = () => page.locator('[data-comment-draft]').filter({ has: commentBox() });
const preview = () => page.locator('[data-team-preview]');

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-660', '```html 代码块：评论里就地渲染成带标题的沙箱框，里面的脚本能跑，能切源码；别的语言照常是代码块'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const html = `<div id="out">acc-等脚本</div><script>document.getElementById('out').textContent = 'acc-脚本跑了'</script>`;
  await api('POST', `/team/v1/issues/${issue.id}/comments`, {
    body: { content: `看图表\n\n\`\`\`html title="acc 图表"\n${html}\n\`\`\`\n\n\`\`\`js\nconsole.log('acc-js')\n\`\`\`` },
  });
  await openIssue(space, issue);
  const block = page.locator('[data-html-block]');
  await block.waitFor();
  assert.equal(await block.count(), 1, 'js 代码块也被当成 HTML 渲染了');
  await block.getByText('acc 图表', { exact: true }).waitFor();
  const frame = block.locator('iframe');
  await frame.waitFor();
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts', 'iframe 的沙箱不是只给 allow-scripts');
  await block.frameLocator('iframe').getByText('acc-脚本跑了', { exact: true }).waitFor({ timeout: 10_000 });
  await page.locator('pre').filter({ hasText: 'acc-js' }).waitFor();

  await press(block.getByRole('tab', { name: '源码', exact: true }));
  const src = block.locator('pre');
  await src.waitFor();
  assert.ok((await src.innerText()).includes('<script>'), '源码视图里没有原文');
  await press(block.getByRole('tab', { name: '预览', exact: true }));
  await src.waitFor({ state: 'detached' });
  assert.ok(await frame.isVisible(), '切回预览后看不到渲染框');
});

test(acc.case('D-2089', '```html 代码块工具栏有「重新加载」：点了隔离页重新跑一遍（脚本重新执行）；切到源码时它不可点'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const html = `<div id="out">acc-等脚本</div><script>document.getElementById('out').textContent = 'acc-第' + Date.now() + '次'</script>`;
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `\`\`\`html title="acc 重载"\n${html}\n\`\`\`` } });
  await openIssue(space, issue);
  const block = page.locator('[data-html-block]');
  await block.waitFor();
  const out = block.frameLocator('iframe').locator('#out');
  await out.filter({ hasText: /^acc-第\d+次$/ }).waitFor({ timeout: 10_000 });
  const before = await out.innerText();
  const src = await block.locator('iframe').getAttribute('src');
  await page.waitForTimeout(50);
  await press(block.getByRole('button', { name: '重新加载', exact: true }));
  await until(async () => (await block.locator('iframe').getAttribute('src').catch(() => src)) !== src, '点「重新加载」后隔离页没换');
  await until(async () => {
    const now = await out.innerText({ timeout: 2_000 }).catch(() => before);
    return /^acc-第\d+次$/.test(now) && now !== before;
  }, '点「重新加载」后脚本没有重新执行');
  await press(block.getByRole('tab', { name: '源码', exact: true }));
  assert.equal(await block.getByRole('button', { name: '重新加载', exact: true }).isDisabled(), true, '看源码时「重新加载」还能点');
});

test(acc.case('D-2030', '侧栏只显示最近交付物，全窗口总览可查看全部文件，Esc 回到任务'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const ids = [];
  for (let i = 0; i < 40; i += 1) ids.push(await uploadBlob(space, `acc-out-${String(i).padStart(2, '0')}.txt`));
  for (let offset = 0; offset < ids.length; offset += 2) {
    await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `acc 交付 ${offset}`, attachment_ids: ids.slice(offset, offset + 2) } });
  }
  await openIssue(space, issue);
  const outputs = page.getByRole('region', { name: '交付物', exact: true });
  await outputs.getByRole('button', { name: /acc-out-39\.txt/ }).waitFor();
  assert.equal(await outputs.getByRole('button', { name: /acc-out-\d+\.txt/ }).count(), 4);
  assert.equal(await outputs.getByRole('button', { name: /acc-out-00\.txt/ }).count(), 0);
  const viewAll = outputs.getByRole('button', { name: /查看全部/ });
  await viewAll.click();
  const overview = page.getByRole('dialog', { name: /交付物/ });
  await overview.waitFor();
  const dialogBox = await overview.boundingBox();
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert.ok(dialogBox && dialogBox.width >= viewport.width - 1 && dialogBox.height >= viewport.height - 1);
  assert.equal(await overview.getByRole('button', { name: /acc-out-\d+\.txt/ }).count(), 40);
  const documents = overview.getByRole('button', { name: /^文档/ });
  await documents.click();
  const list = overview.locator('[data-deliverables-scroll]');
  const file = overview.getByRole('button', { name: /acc-out-39\.txt/ });
  await file.scrollIntoViewIfNeeded();
  const initialScroll = await list.evaluate((el) => el.scrollTop);
  assert.ok(initialScroll > 0, '交付物总览没有滚动');
  await file.click();
  const preview = page.getByRole('dialog', { name: 'acc-out-39.txt', exact: true });
  await preview.waitFor();
  const overviewLayer = page.locator('[data-deliverables-overview]');
  assert.equal(await overviewLayer.isVisible(), true, '打开文件后总览不可见');
  assert.equal(await overviewLayer.locator('[data-team-preview]').count(), 1, '文件预览没有叠在总览上');
  await page.waitForFunction(() => document.querySelector('[data-team-preview]')?.contains(document.activeElement));
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  await overview.waitFor();
  assert.equal(await documents.getAttribute('aria-pressed'), 'true');
  await until(() => file.evaluate((el) => el === document.activeElement), '关闭预览后焦点没有回到原文件');
  assert.equal(await list.evaluate((el) => el.scrollTop), initialScroll);
  await page.keyboard.press('Escape');
  await overview.waitFor({ state: 'hidden' });
  await until(() => viewAll.evaluate((el) => el === document.activeElement), '关闭总览后焦点没有回到「查看全部」');
  const aside = page.locator('[data-testid="aside-dock"] aside');
  const toggle = outputs.locator('button[aria-expanded]').first();
  // 右栏第一个分区头是「属性」，拿它的宽度和左右位置代表整栏内容有没有挪
  const layout = () => aside.evaluate((el) => {
    const head = el.querySelector('button[aria-expanded]').getBoundingClientRect();
    return { contentWidth: el.clientWidth, headLeft: Math.round(head.left), headRight: Math.round(head.right) };
  });
  const open = await layout();

  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-expanded')) === 'false', '「交付物」区没折叠');
  assert.deepEqual(await layout(), open, '折叠「交付物」后右栏内容左右挪了');

  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-expanded')) === 'true', '「交付物」区没展开');
  assert.deepEqual(await layout(), open, '重新展开「交付物」后右栏内容左右挪了');
});

test(acc.case('D-1968', '对话：只挂附件、正文留空也能发送；空框粘贴超长文本折成 pasted-text.txt 后同样能发；正文和附件都没有时发送钮不可用'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const chat = await openChat(space, emp, accName('att-only'));
  const composer = page.locator('[data-chat-composer]');
  const input = composer.getByRole('textbox', { name: '消息', exact: true });
  await input.waitFor();
  const send = composer.getByRole('button', { name: '发送', exact: true });
  const stop = composer.getByRole('button', { name: '停止', exact: true });

  // 空输入框：发送钮不可用
  await until(async () => !(await send.isEnabled()), '正文和附件都没有时发送钮仍然是可点的');

  // 只挂附件：发送钮可用，发出去的消息气泡带着这个附件
  await dispatchFiles(input, 'drop', [{ name: 'acc-only.txt', type: 'text/plain', text: 'only attachment' }]);
  const chip = composer.getByRole('button', { name: '移除 acc-only.txt', exact: true });
  await chip.waitFor();
  assert.equal(await input.textContent(), '', '只挂附件时输入框里不该有字');
  await until(async () => await send.isEnabled(), '只挂了附件，发送钮仍然不可用');
  await press(send);
  await page.locator('[data-role="user"]').getByText('acc-only.txt').first().waitFor({ timeout: 60_000 });
  await until(async () => {
    const page1 = await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`);
    const sent = page1.messages.find((m) => m.role === 'user' && m.attachments.some((a) => a.filename === 'acc-only.txt'));
    return Boolean(sent && sent.content === '');
  }, '服务端没有收到这条纯附件消息');

  // 空框粘贴超长文本：折成 pasted-text.txt，正文还是空的，同样能发
  await until(async () => (await stop.count()) === 0, '上一轮还在跑，等它结束再发下一条', 180_000);
  await dispatchFiles(input, 'paste', [], 'x'.repeat(4001));
  await composer.getByRole('button', { name: '移除 pasted-text.txt', exact: true }).waitFor();
  assert.equal(await input.textContent(), '', '长文本还留在了输入框里');
  await until(async () => await send.isEnabled(), '长文本折成附件后发送钮仍然不可用');
  await press(send);
  await page.locator('[data-role="user"]').getByText('pasted-text.txt').first().waitFor({ timeout: 60_000 });
  await until(async () => {
    const page1 = await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`);
    return page1.messages.some((m) => m.role === 'user' && m.attachments.some((a) => a.filename === 'pasted-text.txt'));
  }, '服务端没有收到长粘贴折成的附件消息');
});

test(acc.case('D-1970', '对话：编辑排队消息把正文和附件一起放回输入框；「全部清空」只撤掉队列、不把附件塞进输入框'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const chat = await openChat(space, emp, accName('queue-edit'));
  const first = await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: 'acc 先运行 `sleep 60`，结束后只回复 OK' } });
  cleanups.unshift(() => api('POST', `/team/v1/runs/${first.run_id}/cancel`).catch(() => {}));
  const blob = await uploadBlob(space, 'acc-queued.txt');
  const queued = await api('POST', `/team/v1/chats/${chat.id}/messages`, {
    body: { locale: 'zh-CN', content: 'acc 排队带附件', attachment_ids: [blob] },
  });
  assert.equal(queued.queued, true, '第二条没有排在第一条后面');

  const queue = page.locator('[aria-label="排队中的消息"]');
  await queue.getByText('acc 排队带附件').waitFor();
  await press(queue.getByRole('button', { name: '编辑（放回输入框）', exact: true }));
  const composer = page.locator('[data-chat-composer]');
  const input = composer.getByRole('textbox', { name: '消息', exact: true });
  await until(async () => (await input.textContent()).includes('acc 排队带附件'), '编辑排队消息后正文没有回到输入框');
  await composer.getByRole('button', { name: '移除 acc-queued.txt', exact: true }).waitFor();

  // 全部清空：队列空了，输入框不该多出内容
  const again = await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: 'acc 再排一条' } });
  assert.equal(again.queued, true, '第三条没有排队');
  await queue.getByText('acc 再排一条').waitFor();
  await press(queue.getByRole('button', { name: '全部清空', exact: true }));
  await queue.waitFor({ state: 'detached' });
  assert.ok(!(await input.textContent()).includes('acc 再排一条'), '「全部清空」不该把消息放回输入框');
});

test(acc.case('D-2290', 'HTML 内嵌预览和附件的目录锚点不增加返回历史'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const filename = 'acc-anchors.html';
  const html = '<a href="#section">Jump</a><div style="height:720px"></div><h2 id="section">Destination</h2>';
  const blob = await uploadBlob(space, filename, 'text/html', Buffer.from(html));
  const fence = '`'.repeat(3);
  await api('POST', `/team/v1/issues/${issue.id}/comments`, {
    body: { content: `${fence}html\n${html}\n${fence}`, attachment_ids: [blob] },
  });
  await openIssue(space, issue);

  async function assertAnchor(frame) {
    const link = frame.getByRole('link', { name: 'Jump' });
    const before = await link.evaluate(() => window.history.length);
    await link.click();
    await until(async () => (await link.evaluate(() => location.hash)) === '#section', '锚点没有更新片段');
    assert.equal(await link.evaluate(() => window.history.length), before, '点击锚点增加了返回历史');
    await until(async () => await frame.locator('#section').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight;
    }), '目标段落没有进入预览区');
  }

  await assertAnchor(page.locator('[data-html-block]').frameLocator('iframe'));
  await page.locator('[data-attachment-id]').filter({ hasText: filename }).click();
  await assertAnchor(preview().frameLocator('iframe'));
});
