// Electron 42 冒烟：D-91 升级后的 Kwork-dev 收发消息、终端、侧栏任务列表、文档工具出 PDF 都正常 [A]。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  APP_CHECKOUT, acc, accName, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, expandRightPanel, node, openNewDraftForProject, sendChatMessage, sessionRow, sidebarProject,
  test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
let page;
let n;
let WS;
let originalEngine;
let sessionId;
const created = [];
const pdfFiles = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    for (const rel of pdfFiles) {
      if ((await n.rpc('fs_list', { workspace: WS, path: '' })).body.result?.entries?.some((e) => e.name === rel)) {
        await n.must('fs_delete', { workspace: WS, path: rel });
      }
    }
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

/** 一道随机加法：答案不在提问里出现，页面上出现答案只能是模型真回复了。 */
function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容。`, answer: String(a + b) };
}

/** 这条会话（没有就新开一条 Claude 会话）。 */
async function ensureSession() {
  if (sessionId) return { id: sessionId };
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  const q = question();
  await sendChatMessage(page, q.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  sessionId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(sessionId);
  return { id: sessionId, q };
}

test(acc.case('D-91', 'Electron 42：发消息收到回复，侧栏任务列表显示这条任务'), async () => {
  const { id, q } = await ensureSession();
  await page.getByText(q.text, { exact: true }).first().waitFor();
  await page.getByText(q.answer).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);
  await sidebarProject(page, WS).waitFor({ state: 'visible' });
  await sessionRow(page, id).waitFor({ state: 'visible' });
  assert.equal(await sessionRow(page, id).count(), 1, '侧栏任务列表里应正好有这一条任务');
});

test(acc.case('D-91', 'Electron 42：终端里执行命令有输出'), async () => {
  await ensureSession();
  // 新会话右侧栏默认收起：先展开，再从空态入口或已有的终端页签打开终端。
  await expandRightPanel(page);
  const open = page.getByRole('button', { name: /^打开终端/ }).filter({ visible: true }).first();
  if (await open.count()) await open.click();
  else await page.getByTestId('right-sidebar-tab-bar').getByText(/^终端 \d+$/).first().click();
  const term = page.locator('.xterm').filter({ visible: true }).first();
  await term.waitFor({ timeout: 20_000 });
  const screen = async () => (await term.locator('.xterm-rows').innerText()).replace(/\n/g, '');
  // 新开的终端要等后台 shell 连上（开始有输出）再输入，否则按键会丢。
  const ready = Date.now() + 20_000;
  while (!(await screen()).trim() && Date.now() < ready) await page.waitForTimeout(300);
  await page.waitForTimeout(1000);
  await term.locator('.xterm-helper-textarea').focus();
  for (const key of ['q', 'Control+C', 'Enter']) await page.keyboard.press(key);
  // 命令里没有 91，只有真的执行了输出里才会出现 acc-e42-91。
  await page.keyboard.type('echo acc-e42-$((90+1))\n');
  const deadline = Date.now() + 15_000;
  let text = '';
  while (Date.now() < deadline) {
    text = await screen();
    if (text.includes('acc-e42-91')) return;
    await page.waitForTimeout(300);
  }
  throw new Error(`终端里应出现 acc-e42-91，实际末尾：${text.slice(-200)}`);
});

/** 用客户端检出里的 pdfjs 打开 PDF，返回页数和全部文字。 */
async function openPdf(bytes) {
  const require = createRequire(path.join(APP_CHECKOUT, 'client', 'package.json'));
  const pdfjs = await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise;
  try {
    let text = '';
    for (let i = 1; i <= doc.numPages; i += 1) {
      text += (await (await doc.getPage(i)).getTextContent()).items.map((item) => item.str).join(' ');
    }
    return { pages: doc.numPages, text };
  } finally {
    await doc.destroy();
  }
}

test(acc.case('D-91', 'Electron 42：让 agent 用文档工具出一份 PDF，文件能打开'), async () => {
  const { id } = await ensureSession();
  await waitSessionIdle(page, id);
  const marker = accName('e42pdf');
  const rel = `${marker}.pdf`;
  pdfFiles.push(rel);
  // kwork_docs 的 render_pdf 由桌面用 Electron 的 printToPDF 排版，再上传回工作区。
  await sendChatMessage(page,
    `请调用 kwork_docs 的 render_pdf 工具，html 参数用 <h1>${marker}</h1>，outPath 用 ${rel}，`
    + '其他参数都用默认值。渲染完只回复 DONE，不要做别的。');
  const allow = page.getByRole('button', { name: '允许一次' }).first();
  const url = `${n.url}/fs/download?workspace=${encodeURIComponent(WS)}&path=${encodeURIComponent(rel)}`;
  const deadline = Date.now() + 150_000;
  let bytes;
  while (Date.now() < deadline) {
    // 审批不是这条要验的：默认权限下弹审批卡就放行。
    if (await allow.count()) await allow.click().catch(() => {});
    const res = await fetch(url, { headers: { Authorization: `Bearer ${n.token}` } });
    if (res.ok) {
      bytes = new Uint8Array(await res.arrayBuffer());
      break;
    }
    await page.waitForTimeout(2000);
  }
  assert.ok(bytes, `150 秒内工作区里没出现 ${rel}`);
  assert.equal(Buffer.from(bytes.subarray(0, 5)).toString('latin1'), '%PDF-', `${rel} 不是 PDF 文件`);
  const pdf = await openPdf(bytes);
  assert.ok(pdf.pages >= 1, `${rel} 打开后页数是 ${pdf.pages}`);
  assert.ok(pdf.text.includes(marker), `${rel} 里应能读到 ${marker}，实际文字：${pdf.text.slice(0, 200)}`);
  await waitSessionIdle(page, id);
});
