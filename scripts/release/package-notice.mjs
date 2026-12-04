// 正式包的收据随产物留存；网络失败后用同一收据重投。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function deliver(receipt) {
  const body = await readFile(receipt, 'utf8');
  const url = (process.env.KWORK_PACKAGE_WEBHOOK_URL ||
    await readFile(path.join(homedir(), '.config/kwork/package-webhook-url'), 'utf8')).trim();
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': createHash('sha256').update(body).digest('hex') },
    body,
  });
  if (!response.ok) throw new Error('Webhook HTTP ' + response.status);
  const result = await response.json();
  if (!['accepted', 'duplicate'].includes(result.status) || !result.run_id) {
    throw new Error('Webhook 未确认派发：' + result.status);
  }
}

export async function packageReady(directory, evidence) {
  if (!/^[a-f0-9]{40}$/.test(evidence.commit) || !evidence.version || !evidence.files.length ||
      !evidence.files.every(f => f.size > 0 && /^[a-f0-9]{64}$/.test(f.sha256))) {
    throw new Error('正式包缺少版本、提交或产物摘要');
  }
  const receipt = path.join(directory, 'package-ready.json');
  await writeFile(receipt, JSON.stringify({ event: 'package_ready', eventPayload: {
    project: 'marcus/kwork', ...evidence,
  } }, null, 2) + '\n');
  try {
    await deliver(receipt);
  } catch (error) {
    throw new Error('正式包已生成，通知未确认。仅重发：node scripts/release/package-notice.mjs retry "' +
      receipt + '"。' + error.message);
  }
}

async function serverPackage(manifestPath, archive) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.dirty !== false) throw new Error('正式包需要干净提交');
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(archive)) {
    size += chunk.length;
    hash.update(chunk);
  }
  await packageReady(path.dirname(archive), {
    component: 'server', version: manifest.version, commit: manifest.commit,
    packagingCommit: manifest.packaging_commit,
    files: [{ name: path.basename(archive), size, sha256: hash.digest('hex') }],
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, first, second] = process.argv.slice(2);
  if (command === 'retry') await deliver(first);
  else if (command === 'server') await serverPackage(first, second);
  else throw new Error('用法：package-notice.mjs retry <收据> | server <manifest> <归档>');
}
