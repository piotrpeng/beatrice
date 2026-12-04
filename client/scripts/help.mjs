// Modified by the Kwork project.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function printHelp(log = console.log) {
  log('\n  Cindy 客户端仓常用指令（按场景分组，说明在上、指令在下，可直接复制）');

  log('\n  桌面端启动:');
  log('    # 推荐：先清理已有 Cindy dev 进程，再启动远程 API 模式');
  log('    # Cindy（Global，默认），读取仓内 config/endpoint.global.json');
  log('    bun run restart:desktop:remote --region=global --isolated=dev');
  log('    # 中国大陆版，读取仓内 config/endpoint.json');
  log('    bun run restart:desktop:remote --region=cn --isolated=dev');
  log('    # Cindy，读取 Global 线上 CDN 端点清单');
  log('    bun run restart:desktop:remote --region=global --isolated=dev --endpoints-cdn');
  log('    # Human 可直接启动；不会先清旧进程，Agent 不要使用');
  log('    bun run dev:desktop:remote');
  log('    bun run dev:desktop:remote --region=cn');
  log('    # 连接本地 http://localhost:3333（只起客户端，不起 server）');
  log('    bun run restart:desktop:local --isolated=dev');

  log('\n  Agent 二进制安装 / 升级（Claude Code、Codex、ripgrep）:');
  log('    # 按 latest.json 当前 pin 安装到本机，不修改 pin');
  log('    # 安装当前平台的全部三种二进制');
  log('    bun run install:agent-binaries');
  log('    # 只安装当前平台的指定二进制');
  log('    bun run install:claude');
  log('    bun run install:codex');
  log('    bun run install:ripgrep');
  log('    # 升级到上游最新版：下载全平台二进制，并修改对应 latest.json pin');
  log('    bun run update:claude');
  log('    bun run update:codex');
  log('    bun run update:ripgrep');
  log('    # 依次把三种二进制全部升级到上游最新版');
  log('    bun run update:vendors');
  log('    # 固定到指定版本：下面是完整示例，会修改 latest.json pin');
  log('    bun run update:claude 2.1.199');
  log('    bun run update:codex 0.144.1');
  log('    bun run update:ripgrep 15.1.0');
  log('    # 发布到 CDN 不在本仓：见同级 cindy-binary-release 工程（bun run release:<kind>）');

  log('\n  开发检查:');
  log('    bun run lint');
  log('    bun run test:runner');
  log('    bun run test:unit');
  log('    # 排查并发相关问题时，可把 workspace runner 临时退回串行');
  log('    bun run test:unit -- --workspace-concurrency=1');
  log('    bun run benchmark:desktop-workers -- --workers=1,2,4,8 --output=<report.json>');
  log('    bun run test:all');
  log('    bun run test:db');
  log('    bun run test:guard');
  log();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  printHelp();
}
