// 协同插话：D-88 Lead 给正在干活的 Worker 发一条「插话」消息 → Worker 在当前这一轮里就收到，不等这一轮结束 [A]。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, accName, after, app, before, deleteSession, detach, ensureFixtureProject, newSession, test,
  waitSessionIdle,
} from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档' };
let page;
let WS;
const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

const stream = () => page.locator('.msg-stream-items');

test(acc.case('D-88', '协同里 Lead 给正在干活的 Worker 插话，Worker 在当前这一轮就收到'), weekly, async () => {
  const first = accName('first').toUpperCase();
  const steered = accName('steered').toUpperCase();
  // Worker 先睡 90 秒；Lead 派完立刻用 delivery=steer 插话改口令。插进当前这一轮时，Worker 睡完回报的是新口令，
  // send_to_worker 的回执带 steered=true；如果只是排队，要等这一轮结束才收到，回报的会是旧口令。
  const id = await newSession(page, WS,
    '请开启协同模式（start_team），创建一个 worker（create_worker，名字用 acc-worker），用 send_to_worker 给它派活：'
    + `「用命令行执行 sleep 90，执行完只用 send_to_lead 回报 ${first}」。`
    + `派完后立刻再调用一次 send_to_worker，delivery 设为 steer，内容是「sleep 结束后改为回报 ${steered}」。`
    + '然后等 worker 的回报，收到后调用 end_team 结束协同。最后只回复两行：第一行写 STEERED= 加第二次 send_to_worker 回执里 steered 的值'
    + '（没有这个字段就写 false），第二行原样写 worker 回报的内容。');
  created.push(id);
  // Lead 派完活这一轮就结束了，等 worker 回报把它叫醒后才会写出最终两行。
  await stream().getByText(/STEERED=(true|false)/).last().waitFor({ timeout: 540_000 });
  await waitSessionIdle(page, id, 60_000);

  const finalReply = (await stream().locator(':scope > *').last().innerText()).trim();
  assert.match(finalReply, /STEERED=true/, `插话应进了 worker 当前这一轮，实际：${finalReply.slice(0, 300)}`);
  assert.ok(finalReply.includes(steered), `worker 这一轮回报的应是插话里的新口令 ${steered}，实际：${finalReply.slice(0, 300)}`);
  assert.ok(!finalReply.includes(first), 'worker 不应先按旧口令回报（插话没等这一轮结束）');
});
