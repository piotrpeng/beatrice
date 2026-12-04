import { spawn } from 'node:child_process';

import { createLogger } from './logger.js';

const log = createLogger('media/clipboard-windows');

/**
 * Windows: PowerShell `Set-Clipboard -LiteralPath` 写 CF_HDROP（文件引用）。
 *
 * 剪贴板在 Windows 上是独占资源：任意进程 OpenClipboard 期间（输入法、截图
 * 工具、钉钉这类剪贴板监视者是常客），其他进程的写入会以 ExternalException
 * 失败。这类失败是瞬时的，按退避序列重试即可消掉；重试耗尽才向 renderer
 * 报人话文案，PowerShell 原始 stderr 只进日志。
 */

/** 重试退避序列（毫秒），总预算 ~1.6s，对用户主动动作可接受。 */
export const SET_CLIPBOARD_RETRY_DELAYS_MS: readonly number[] = [120, 240, 480, 800];

/** 重试耗尽后给 renderer 的文案；不带 PowerShell 原始输出（乱码无诊断价值）。 */
export const CLIPBOARD_WRITE_FAILED_MESSAGE =
  '复制到剪贴板失败，剪贴板可能被其他程序占用，请稍后重试';

/**
 * PowerShell 控制台错误文本按系统 OEM 码页输出（中文 Windows 是 GBK），按
 * UTF-8 解会得到乱码。Electron 自带 full-ICU，TextDecoder 认 GBK；运行环境
 * 不支持该 label 时（抛 RangeError）回退 UTF-8。
 */
export function decodePowerShellOutput(data: Buffer): string {
  try {
    return new TextDecoder('gbk').decode(data);
  } catch {
    return data.toString();
  }
}

interface SpawnResult {
  code: number | null;
  stderr: string;
}

type SpawnFn = typeof spawn;

function runSetClipboard(spawnImpl: SpawnFn, psCommand: string): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const proc = spawnImpl('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCommand], {
      windowsHide: true,
    });
    let stderr = '';
    proc.stderr?.on('data', (d: Buffer) => {
      stderr += decodePowerShellOutput(d);
    });
    proc.on('error', reject);
    proc.on('exit', (code) => resolve({ code, stderr }));
  });
}

/**
 * 把 absPath 以文件引用形式写进剪贴板。单引号内的 PS 字符串是字面量，只有
 * `'` 本身要翻倍转义；路径里的空格、`$`、反引号都安全。spawn 失败（如找不到
 * powershell）原样抛出不重试；非零退出的瞬时占用按 retryDelaysMs 退避重试。
 */
export async function copyFileToClipboardWindowsWithRetry(
  absPath: string,
  spawnImpl: SpawnFn = spawn,
  retryDelaysMs: readonly number[] = SET_CLIPBOARD_RETRY_DELAYS_MS,
): Promise<void> {
  const escaped = absPath.replace(/'/g, "''");
  const psCommand = `Set-Clipboard -LiteralPath '${escaped}'`;

  for (let attempt = 0; ; attempt += 1) {
    const { code, stderr } = await runSetClipboard(spawnImpl, psCommand);
    if (code === 0) return;
    log.warn('Set-Clipboard failed', {
      attempt: attempt + 1,
      exitCode: code,
      stderr: stderr.trim() || '(no stderr)',
    });
    if (attempt >= retryDelaysMs.length) {
      throw new Error(CLIPBOARD_WRITE_FAILED_MESSAGE);
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
  }
}
