import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const desktopPid = Number(process.argv[2]);

async function inspect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
      setTimeout(() => reject(new Error('CDP connect timeout')), 1000).unref();
    });
    let id = 0;
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const requestId = ++id;
      const onMessage = (event) => {
        const response = JSON.parse(event.data);
        if (response.id !== requestId) return;
        socket.removeEventListener('message', onMessage);
        if (response.error) reject(new Error(response.error.message));
        else resolve(response.result);
      };
      socket.addEventListener('message', onMessage);
      setTimeout(() => reject(new Error(`${method} timed out`)), 3000).unref();
      socket.send(JSON.stringify({ id: requestId, method, params }));
    });
    const { result } = await call('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const panel = document.querySelector('[data-testid="login-panel-awb"]');
        const submit = document.querySelector('[data-testid="login-awb-submit"]');
        const rect = submit?.getBoundingClientRect();
        const hit = rect?.width && rect.height
          ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          : null;
        return {
          title: document.title,
          language: document.documentElement.lang,
          platform: window.electronAPI?.platform,
          loginVisible: Boolean(panel && hit && submit.contains(hit))
        };
      })()`,
    });
    if (!result.value?.loginVisible) return null;
    const screenshot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile('/output/login.png', Buffer.from(screenshot.data, 'base64'));
    return result.value;
  } finally {
    socket.close();
  }
}

const started = performance.now();
let lastError;
try {
  probe: while (performance.now() - started < 120_000) {
    process.kill(desktopPid, 0);
    try {
      const version = await fetch('http://127.0.0.1:9222/json/version', { signal: AbortSignal.timeout(1000) }).then(r => r.json());
      const targets = await fetch('http://127.0.0.1:9222/json/list', { signal: AbortSignal.timeout(1000) }).then(r => r.json());
      for (const target of targets.filter(t => t.type === 'page' && t.url.startsWith('file:'))) {
        const login = await inspect(target);
        if (!login) continue;
        const evidence = { ...login, browser: version.Browser, elapsedSeconds: Math.round((performance.now() - started) / 1000) };
        await writeFile('/output/result.json', JSON.stringify(evidence, null, 2) + '\n');
        console.log(JSON.stringify(evidence));
        lastError = null;
        break probe;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(1000);
  }
  if (lastError !== null) throw new Error(`未验证到 Linux 客户端登录页：${lastError?.message ?? '登录页未显示'}`);
} finally {
  for (const name of ['memory.peak', 'memory.swap.peak', 'memory.events']) {
    try {
      await writeFile(`/output/${name}`, await readFile(`/sys/fs/cgroup/${name}`));
    } catch {
      // 某些内核没有对应计数。
    }
  }
}
