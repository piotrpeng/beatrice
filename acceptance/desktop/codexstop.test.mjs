// D-1966：主停止必须真实中断 Codex 的全部后代，AWB / SSH 使用同一个原生引擎。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, accName, after, app, chooseCodexGpt6Model, chooseEngine, choosePermission,
  deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject, go, node,
  openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

// 经公开 transcript RPC 观察 Codex 自己的记录，不用 UI 卡片推断线程已经停止。
async function readNativeThreads(n, since) {
  const listed = await n.must('transcript_list', { agent: 'codex', since_ms: since, max_files: 2000 });
  assert.ok(!listed.truncated, '本次原生记录列表被截断');
  const threads = [];
  for (const file of listed.files) {
    const rows = [];
    let offset = 0;
    while (offset < file.size) {
      const { transcript } = await n.must('transcript_read', {
        agent: 'codex', path: file.path, offset, max_bytes: 1_000_000,
      });
      assert.ok(transcript, `原生记录消失：${file.path}`);
      assert.ok(transcript.nextOffset > offset, `原生记录读取没有前进：${file.path}`);
      rows.push(...transcript.content.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)));
      offset = transcript.nextOffset;
      if (transcript.eof) break;
    }
    const meta = rows.find((row) => row.type === 'session_meta')?.payload;
    if (meta) threads.push({
      id: meta.id,
      parent: meta.source?.subagent?.thread_spawn?.parent_thread_id,
      rows,
    });
  }
  return threads;
}

async function waitNative(n, since, predicate, message, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const threads = await readNativeThreads(n, since);
    if (predicate(threads)) return threads;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(message);
}

function toolCalls(thread) {
  return thread.rows.filter((row) => row.type === 'response_item'
    && ['function_call', 'custom_tool_call'].includes(row.payload?.type)).length;
}

function active(thread) {
  const lifecycle = thread.rows.filter((row) => row.type === 'event_msg'
    && ['task_started', 'task_complete', 'turn_aborted'].includes(row.payload?.type));
  return lifecycle.at(-1)?.payload.type === 'task_started';
}

function aborted(thread) {
  return thread.rows.some((row) => row.type === 'event_msg' && row.payload?.type === 'turn_aborted');
}

function descendants(threads, root) {
  const ids = new Set([root]);
  for (let size = -1; size !== ids.size;) {
    size = ids.size;
    for (const thread of threads) if (ids.has(thread.parent)) ids.add(thread.id);
  }
  return threads.filter((thread) => thread.id !== root && ids.has(thread.id));
}

after(async () => { await detach(); });

for (const ssh of [false, true]) {
  test(acc.case('D-1966', `主停止连停后台及嵌套子代理，其他任务继续且能发新消息（Solo Codex · ${ssh ? 'SSH' : 'AWB'}）`),
    { skip: !WEEKLY && '每周档', timeout: 600_000 }, async () => {
      const { page } = await app();
      const n = await node();
      const project = ssh ? await ensureFixtureSshProject(page) : await ensureFixtureProject(page);
      const sessions = [];
      const since = Date.now() - 2000;
      const marker = accName('stop-descendants');
      const otherMarker = accName('other-task');
      try {
        // 两个任务都通过真实输入和原生 spawn_agent 驱动。
        for (const [name, prompt] of [
          [otherMarker, '请不断在前台逐条执行 `sleep 2 && echo acc-other-alive`，至少持续五分钟，不要启动子代理，不要提前结束。'],
          [marker, '请用 spawn_agent 启动两个后台子代理：A 不断逐条执行 `sleep 2 && echo acc-child-a`，至少五分钟；B 先用 spawn_agent 启动一个孙代理不断逐条执行 `sleep 2 && echo acc-grandchild`，然后 B 自己不断逐条执行 `sleep 2 && echo acc-child-b`，至少五分钟。你启动后不要等待它们，回复「acc-background-ready」，再在前台不断逐条执行 `sleep 2 && echo acc-root`，至少五分钟。不要 close_agent，不要提前结束。'],
        ]) {
          await openNewDraftForProject(page, project, ssh ? { worktree: null } : undefined);
          await chooseEngine(page, 'Codex');
          await chooseCodexGpt6Model(page);
          await choosePermission(page, '完全访问');
          await sendChatMessage(page, `${name} ${prompt} 每条 echo 后附上本线程递增的轮次数字，每次调用的命令参数都要不同，不要重复相同工具参数。`);
          await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
          sessions.push(page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1]);
        }
        const initial = await waitNative(n, since, (threads) => {
          const root = threads.find((thread) => !thread.parent && thread.rows.some((row) =>
            row.type === 'response_item' && row.payload?.role === 'user' && JSON.stringify(row.payload).includes(marker)));
          if (!root) return false;
          const children = descendants(threads, root.id);
          return active(root) && children.length >= 3 && children.every((thread) => active(thread) && toolCalls(thread) >= 2)
            && children.some((thread) => children.some((parent) => parent.id === thread.parent));
        }, '没有观察到两个运行中后台子代理及一层嵌套的真实工具调用');
        const root = initial.find((thread) => !thread.parent && thread.rows.some((row) =>
          row.type === 'response_item' && row.payload?.role === 'user' && JSON.stringify(row.payload).includes(marker)));
        const children = descendants(initial, root.id);
        const other = initial.find((thread) => !thread.parent && thread.rows.some((row) =>
          row.type === 'response_item' && row.payload?.role === 'user' && JSON.stringify(row.payload).includes(otherMarker)));
        assert.ok(other && active(other), '未找到仍在运行的独立任务原生线程');
        await page.locator('.msg-stream-items').getByText('acc-background-ready', { exact: true }).waitFor({ timeout: 30_000 });
        await page.getByRole('button', { name: '停止生成', exact: true }).click();
        await waitSessionIdle(page, sessions[1], 30_000);
        const stopped = await waitNative(n, since, (threads) => [root, ...children].every((target) =>
          threads.some((thread) => thread.id === target.id && aborted(thread))), '主停止后仍有原生子 / 孙线程没有 turn_aborted', 30_000);
        const stoppedCounts = new Map([root, ...children].map((target) => [target.id, toolCalls(stopped.find((thread) => thread.id === target.id))]));
        await page.waitForTimeout(8000);
        const later = await readNativeThreads(n, since);
        assert.equal(descendants(later, root.id).length, children.length, '停止后不应再生成后代');
        for (const [id, count] of stoppedCounts) {
          assert.equal(toolCalls(later.find((thread) => thread.id === id)), count, `停止后的 ${id} 仍调用工具或自动续跑`);
        }
        const otherLater = later.find((thread) => thread.id === other.id);
        assert.ok(!aborted(otherLater), '其他任务被连带中断');
        assert.ok(toolCalls(otherLater) > toolCalls(other), '其他任务没有继续调用工具');
        await sendChatMessage(page, 'acc：不要恢复旧工作，不用工具，只回复 acc-stop-continued');
        await page.locator('.msg-stream-items').getByText('acc-stop-continued', { exact: true }).waitFor({ timeout: 120_000 });
        await waitSessionIdle(page, sessions[1]);
      } finally {
        const errors = [];
        for (const id of sessions.reverse()) {
          try {
            await go(page, `#/cc-agent/${id}`);
            await page.evaluate((sessionId) => window.electronAPI.maker.abortSession(sessionId), id);
            await deleteSession(page, id);
          } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'D-1966 清理任务失败');
      }
    });
}
