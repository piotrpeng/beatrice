// D-2216 打开超过 2 MB 的文本文件。
// 每一步都经 Server 接口独立核对，不只看界面。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  acc, accName, after, app, before, closeMenus, detach, ensureFixtureProject, fileRow as row, go, node,
  openNewDraftForProject, press, projectMenu, test, waitFileInRightPanel,
} from './desktop.mjs';

let page;
let n;
let WS;
const DIR = accName('dir');
const DROP_DIR = accName('drop');
const BIG = `${accName('big')}.log`;
const localDirs = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  // 文件树是虚拟列表：先清掉以前留下的 acc- 文件，免得新建的行排到可视区外渲染不出来。
  await n.shell(WS, 'rm -rf acc-dir-* acc-drop-* acc-mention-* acc-probe acc-top.txt');
});

after(async () => {
  try {
    const list = await n.rpc('fs_list', { workspace: WS, path: DIR });
    for (const e of list.body.result?.entries ?? []) await n.rpc('fs_delete', { workspace: WS, path: `${DIR}/${e.name}` });
    await n.rpc('fs_delete', { workspace: WS, path: DIR });
    await n.shell(WS, `rm -rf ${DROP_DIR} ${BIG}`);
    for (const d of localDirs) rmSync(d, { recursive: true, force: true });
  } finally {
    await detach();
  }
});

const fileRow = (name) => row(page, name);

async function openFiles() {
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  await projectMenu(page, WS, '查看文件');
  await page.waitForFunction(() => location.hash.includes('/cc-agent/files/'));
}

async function refresh() {
  const btn = page.locator('button[aria-busy]').first();
  await btn.click();
  await page.waitForFunction((el) => el.getAttribute('aria-busy') === 'false', await btn.elementHandle(), { timeout: 15_000 });
}

async function serverNames(path) {
  const r = await n.rpc('fs_list', { workspace: WS, path });
  return (r.body.result?.entries ?? []).map((e) => e.name);
}

async function eventually(fn, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((r) => setTimeout(r, 300));
  }
}

test(acc.case('D-17', '打开文件编辑保存，关掉重开内容已保存'), async () => {
  await n.must('fs_write', { workspace: WS, path: `${DIR}/edit.txt`, content: 'before' });
  await openFiles();
  await refresh();
  // 目录可能还保持着上个用例展开的状态，这时再点会收起。
  if (!(await fileRow('edit.txt').waitFor({ timeout: 2000 }).then(() => true, () => false))) await fileRow(DIR).click();
  await fileRow('edit.txt').click();
  const editor = page.locator('.cm-content').first();
  await editor.getByText('before').waitFor();

  const text = accName('saved');
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type(text);
  await page.keyboard.press('Control+S');
  await eventually(async () => (await n.rpc('fs_read', { workspace: WS, path: `${DIR}/edit.txt` })).body.result?.content === text,
    'Server 上的文件内容应变成保存的新内容');

  // 以前的运行可能留着同名页签，关最后打开的这个。
  await press(page.getByRole('button', { name: '关闭 edit.txt' }).last());
  await fileRow('edit.txt').click();
  await page.locator('.cm-content').first().getByText(text).waitFor();
});

test(acc.case('D-445', '拖本机文件到文件夹行上松手：上传进该文件夹，拖入遮罩和落点高亮都消失'), async () => {
  await n.must('fs_mkdir', { workspace: WS, path: DROP_DIR });
  const local = mkdtempSync(path.join(tmpdir(), 'acc-drop-'));
  localDirs.push(local);
  const name = `${accName('dropped')}.txt`;
  writeFileSync(path.join(local, name), 'dropped');
  // 拖入遮罩只在右侧栏的文件浏览器里有，「查看文件」页没有。
  await openNewDraftForProject(page, WS);
  await waitFileInRightPanel(page, DROP_DIR);
  const target = fileRow(DROP_DIR);

  // 系统拖拽 Playwright 造不出来：用文件框塞一个带磁盘路径的 File，再对行派发拖拽事件。
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'acc-drop-input';
    input.hidden = true;
    document.body.append(input);
  });
  await page.setInputFiles('#acc-drop-input', path.join(local, name));
  const fire = (type) => target.evaluate((el, type) => {
    const input = document.getElementById('acc-drop-input');
    window.__accDropDt ??= new DataTransfer();
    if (!window.__accDropDt.files.length) window.__accDropDt.items.add(input.files[0]);
    el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: window.__accDropDt }));
  }, type);
  const overlay = page.getByTestId('file-browser-drop-overlay');
  try {
    await fire('dragenter');
    await fire('dragover');
    await overlay.waitFor({ timeout: 5000 });
    await page.waitForFunction((el) => el.className.includes('ring-inset'), await target.elementHandle(), { timeout: 5000 });
    await fire('drop');
  } finally {
    await page.evaluate(() => {
      document.getElementById('acc-drop-input')?.remove();
      delete window.__accDropDt;
    });
  }

  await eventually(async () => (await serverNames(DROP_DIR)).includes(name), `Server 上 ${DROP_DIR} 里应出现拖入的 ${name}`, 30_000);
  await overlay.waitFor({ state: 'detached', timeout: 5000 })
    .catch(() => assert.fail('松手后虚线拖入遮罩应消失'));
  assert.ok(!(await target.getAttribute('class')).includes('ring-inset'), '松手后文件夹行的落点高亮应消失');
});

test(acc.case('D-2216', '打开超过 2 MB 的文本文件：取回后预览出内容，不报读取失败'), async () => {
  const head = `ACC-BIG-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  // 3 MB 多一点，超过 Server 整读文件的 2 MiB 上限。
  await n.shell(WS, `{ echo ${head}; yes 'acc filler line 0123456789abcdef' | head -c 3200000; } > ${BIG}`, 60_000);
  const size = ((await n.must('fs_list', { workspace: WS, path: '' })).entries ?? []).find((e) => e.name === BIG)?.size ?? 0;
  assert.ok(size > 3_000_000, `准备的文件只有 ${size} 字节，验不到大文件`);

  await openFiles();
  await refresh();
  await fileRow(BIG).click();
  const body = page.locator('pre').filter({ hasText: head }).first();
  await body.waitFor({ timeout: 60_000 }).catch(async () => {
    const shown = await page.getByText(/读取文件失败|file too large/).first().textContent().catch(() => null);
    assert.fail(`预览区没出现文件开头的 ${head}${shown ? `，界面显示：${shown}` : ''}`);
  });
  assert.equal(await page.getByText(/读取文件失败|file too large/).count(), 0, '不该再显示读取失败或英文报错');
});
