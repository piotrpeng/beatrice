// 视频：D-78 回复里 Markdown 引用的视频出播放卡片、D-79 回复里视频路径标签点开在应用内播放、
// D-80 文件浏览器里大视频边播边取。视频经 Server 接口放进工作区，播放结果看界面上的 <video>。
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  acc, accName, after, app, before, chooseEngine, chooseModel, closeMenus, deleteSession, detach,
  ensureFixtureProject, fileRow, go, node, openNewDraftForProject, projectMenu, sendChatMessage, test,
  waitSessionIdle,
} from './desktop.mjs';

/** 两个引擎的模型目录里都有、出字快的模型。 */
const FAST_MODEL = 'glm-5.3-flash';
const DIR = accName('video');
const NAME = `${accName('clip')}.webm`;
const REL = `${DIR}/${NAME}`;
const MIN_BYTES = 2 * 1024 * 1024;
let page;
let n;
let WS;
const created = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  // 现录一段噪点画面：噪点压不小，几秒就超过 2 MB（Server 整读文件的上限）。
  const b64 = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    const frame = ctx.createImageData(canvas.width, canvas.height);
    const recorder = new MediaRecorder(canvas.captureStream(30), {
      mimeType: 'video/webm;codecs=vp8',
      videoBitsPerSecond: 8_000_000,
    });
    const chunks = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const timer = setInterval(() => {
      for (let i = 0; i < frame.data.length; i += 4) {
        frame.data[i] = Math.random() * 255;
        frame.data[i + 1] = Math.random() * 255;
        frame.data[i + 2] = Math.random() * 255;
        frame.data[i + 3] = 255;
      }
      ctx.putImageData(frame, 0, 0);
    }, 33);
    recorder.start(500);
    await new Promise((r) => setTimeout(r, 5000));
    clearInterval(timer);
    await new Promise((r) => { recorder.onstop = r; recorder.stop(); });
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  });
  await n.must('fs_mkdir', { workspace: WS, path: DIR });
  await n.must('fs_write_bytes', { workspace: WS, path: REL, content_base64: b64 });
  const entries = (await n.must('fs_list', { workspace: WS, path: DIR })).entries ?? [];
  const size = entries.find((e) => e.name === NAME)?.size ?? 0;
  assert.ok(size > MIN_BYTES, `准备的视频只有 ${size} 字节，没超过 2 MB，D-80 验不到大文件`);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    await n.must('fs_delete', { workspace: WS, path: REL });
    await n.must('fs_delete', { workspace: WS, path: DIR });
  } finally {
    await detach();
  }
});

/** 等某个 <video> 真的播起来：拿到画面数据且播放进度在往前走。 */
async function assertPlaying(video, what) {
  const handle = await video.elementHandle();
  await page.waitForFunction((el) => el.readyState >= 2, handle, { timeout: 30_000 })
    .catch(async () => assert.fail(`${what}：视频没加载出画面（src=${await video.getAttribute('src')}）`));
  await video.evaluate((el) => { el.muted = true; return el.play(); });
  await page.waitForFunction((el) => el.currentTime > 0.3 && !el.error, handle, { timeout: 30_000 })
    .catch(() => assert.fail(`${what}：视频没往下播`));
}

const lightboxVideo = () => page.locator('video[autoplay][loop]').last();

async function closeLightbox() {
  await page.keyboard.press('Escape');
  await lightboxVideo().waitFor({ state: 'detached' });
}

/** agent 原样回出一段话：Markdown 图片语法引用视频，后面跟裸路径。两条用例共用这一个会话。 */
let replied;
async function replyWithVideo() {
  if (replied) return replied;
  replied = (async () => {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, 'Claude');
    await chooseModel(page, FAST_MODEL);
    // 输入框里换行等于回车发送，提示词只能是一行。
    await sendChatMessage(page, `请把冒号后面这段原样作为你的完整回复，不要改动、不要加任何其他内容，也不要调用工具：![acc-clip](${REL}) 视频文件：${REL}`);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    await waitSessionIdle(page, id);
    return id;
  })();
  return replied;
}

test(acc.case('D-78', '回复里 Markdown 引用的工作区视频出播放卡片，点开在应用内播放'), async () => {
  await replyWithVideo();
  const stream = page.locator('.msg-stream-items');
  const card = stream.getByRole('button', { name: 'acc-clip', exact: true });
  await card.waitFor({ timeout: 30_000 });
  assert.equal(await stream.locator('img[alt="acc-clip"]').count(), 0, '视频不应被当成图片渲染');
  await card.click();
  await assertPlaying(lightboxVideo(), '播放卡片点开的大屏');
  await closeLightbox();
});

test(acc.case('D-79', '回复里的视频路径标签点开在应用内大屏播放'), async () => {
  await replyWithVideo();
  const stream = page.locator('.msg-stream-items');
  const chip = stream.locator('a').filter({ hasText: NAME }).last();
  await chip.waitFor({ timeout: 30_000 });
  await chip.click();
  await assertPlaying(lightboxVideo(), '路径标签点开的大屏');
  await closeLightbox();
});

/** 本机远程文件缓存里有没有这份视频（整份下载过就会留在这里）。 */
function cachedCopies() {
  const root = path.join(process.env.APPDATA ?? '', 'Kwork-dev', 'remote-file-cache');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true }).filter((p) => String(p).endsWith(NAME));
}

test(acc.case('D-80', '文件浏览器里打开超过 2 MB 的视频直接播放，不整份下载'), async () => {
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  await projectMenu(page, WS, '查看文件');
  await page.waitForFunction(() => location.hash.includes('/cc-agent/files/'));
  await page.locator('button[aria-busy]').first().click();
  const file = fileRow(page, NAME);
  if (!(await file.waitFor({ timeout: 5000 }).then(() => true, () => false))) await fileRow(page, DIR).click();
  await file.click();
  const video = page.locator('video[controls]:not([autoplay])').filter({ visible: true }).first();
  await video.waitFor({ timeout: 30_000 });
  await assertPlaying(video, '文件浏览器预览');
  assert.deepEqual(cachedCopies(), [], '视频应边播边取，本机缓存里不该有整份副本');
});
