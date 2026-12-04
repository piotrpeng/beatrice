import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { packageReady, deliver } from './package-notice.mjs';

test('失败保留收据，重投使用相同的事件、产物摘要和去重键', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pkg-receipt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attempts = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    attempts.push([req.headers['idempotency-key'], JSON.parse(Buffer.concat(parts))]);
    res.writeHead(attempts.length === 1 ? 503 : 200);
    res.end(JSON.stringify({status: 'accepted', run_id: 'isolated-test'}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const old = process.env.KWORK_PACKAGE_WEBHOOK_URL;
  process.env.KWORK_PACKAGE_WEBHOOK_URL = 'http://127.0.0.1:' + server.address().port;
  t.after(() => {
    if (old === undefined) delete process.env.KWORK_PACKAGE_WEBHOOK_URL;
    else process.env.KWORK_PACKAGE_WEBHOOK_URL = old;
  });
  const evidence = {component: 'client', platform: 'win32-x64', version: '1.0.0',
    commit: 'a'.repeat(40), files: [{name: 'fixture.zip', size: 3, sha256: 'b'.repeat(64)}]};
  await assert.rejects(packageReady(dir, evidence), /正式包已生成/);
  const receipt = path.join(dir, 'package-ready.json');
  await deliver(receipt);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(JSON.parse(await readFile(receipt, 'utf8')).event, 'package_ready');
  assert.deepEqual(attempts[0][1].eventPayload, {project: 'marcus/kwork', ...evidence});
});
