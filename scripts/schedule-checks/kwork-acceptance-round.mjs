// 「Kwork 验收轮」定时任务的前置检查，在 Server 工作区里执行：远端 main 还停在上一轮验收的提交上，
// 说明没有新提交，跳过本轮不启动 agent。上一轮的提交由验收轮收尾时写进 <git 公共目录>/kwork-acceptance-round.last。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 60_000 }).trim();

const remote = git('ls-remote', 'origin', 'refs/heads/main').split(/\s+/)[0];
if (!/^[0-9a-f]{40}$/.test(remote)) {
  console.error(`读不到远端 main 的提交：${remote}`);
  process.exit(1);
}
let last = '';
try {
  last = readFileSync(path.resolve(repo, git('rev-parse', '--git-common-dir'), 'kwork-acceptance-round.last'), 'utf8').trim();
} catch {
  // 没有记录就放行，验收轮自己会报算不出范围
}
console.log('KWORK_PRECHECK_OK');
if (remote === last) {
  console.log(`没有新提交（${remote.slice(0, 10)}），跳过本轮`);
  process.exit(2);
}
console.log(`有新提交：${last ? last.slice(0, 10) : '无记录'} -> ${remote.slice(0, 10)}`);
