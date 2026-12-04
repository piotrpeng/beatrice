import path from "node:path";

/**
 * 解析「该怎么调用 bun」。
 *
 * bun 是单一原生可执行文件，直接 spawn 即可，不需要按包管理器的发行形态分支：
 * 交给 node 执行二进制会按 JS 解析 Mach-O／PE 并抛 SyntaxError，只有真的
 * JS 入口才该走 node。
 */
const WINDOWS_CMD_ARG_ENV_PREFIX = "CINDY_BUN_CMD_ARG_";

/**
 * @param {string[]} args 传给 bun 的参数
 * @param {{ execPath?: string, platform?: NodeJS.Platform | string, comSpec?: string, bunExecPath?: string }} options
 * 允许注入 execPath／platform 覆写，便于测试；生产路径默认从 Node runtime 取 platform。
 * @returns {{ command: string, args: string[], shell: boolean, windowsVerbatimArguments?: boolean, env?: Record<string, string> }}
 */
export function resolveBunInvocation(args, options = {}) {
  const platform = options.platform ?? process.platform;
  const isWindows = platform === "win32";
  // 显式传 bunExecPath（含 undefined）视为「调用方已决定」，不再回落环境变量；
  // 否则 npm_execpath 在 bun run 下指向 bun 自身，测试无法隔离环境。
  const hasBunExecPathOption = Object.prototype.hasOwnProperty.call(
    options,
    "bunExecPath",
  );
  const candidate = hasBunExecPathOption
    ? options.bunExecPath
    : process.env.npm_execpath;
  const bunExecPath = usableBunExecPath(candidate, () => true);
  if (bunExecPath) {
    if (!isWindows) return { command: bunExecPath, args, shell: false };
    return resolveWindowsBunThroughCmd(bunExecPath, args, options.comSpec);
  }
  if (isWindows) return resolveWindowsBunThroughCmd("bun", args, options.comSpec);
  return { command: "bun", args, shell: false };
}

function resolveWindowsBunThroughCmd(bunCommand, args, comSpec = process.env.ComSpec) {
  const env = {};
  const commandLine = [bunCommand, ...args]
    .map((arg, index) => {
      const name = `${WINDOWS_CMD_ARG_ENV_PREFIX}${index}`;
      env[name] = escapeWindowsCmdEnvArg(arg);
      return quoteWindowsCmdExpansion(name);
    })
    .join(" ");
  return {
    command: comSpec || "cmd.exe",
    args: ["/d", "/s", "/v:off", "/c", `"${commandLine}"`],
    env,
    shell: false,
    windowsVerbatimArguments: true,
  };
}

function quoteWindowsCmdExpansion(name) {
  return `"%${name}%"`;
}

function escapeWindowsCmdEnvArg(arg) {
  return String(arg).replace(/"/g, '""');
}

/**
 * 判断一个路径是否是可信的 bun 入口：它可能残留自另一个环境，或指向已删除
 * 的文件。不可用时返回 undefined，交给 {@link resolveBunInvocation} 退回 PATH 解析。
 *
 * @param {string | undefined} execPath
 * @param {(target: string) => boolean} exists
 * @returns {string | undefined}
 */
export function usableBunExecPath(execPath, exists) {
  if (!execPath) return undefined;
  if (!/^bun(\.exe)?$/i.test(path.basename(execPath))) return undefined;
  return exists(execPath) ? execPath : undefined;
}
