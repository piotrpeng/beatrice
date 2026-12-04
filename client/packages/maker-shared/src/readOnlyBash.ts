/**
 * 判断一条 Bash 命令是否确定不写文件 —— 命中才允许跳过轮次改动集的 partial 降级。
 *
 * 轮次改动集只能精确捕获 Write / Edit / MultiEdit / NotebookEdit 声明的路径; Bash
 * 执行前无从知道会动哪些文件, 所以默认把整轮标成 partial。但绝大多数 Bash 调用是
 * `git status` / `ls` / `grep` 这类纯读命令, 一个字节都没写, 却照样让卡片降级并挂
 * 警告条 —— 提示永远亮就等于没有提示。
 *
 * 这里用**白名单**收窄降级触发: 首个词命中只读表、没带会写盘的参数、且整条命令没有
 * 输出重定向, 才认定不写文件; 认不出的命令(含未知二进制、脚本、构建工具)一律当成会写。
 * 方向刻意保守 —— 宁可多报一次 partial, 不可漏报导致用户以为改动可撤销。
 *
 * 本机 Claude 会话(maker-core 的 turnChangeCaptureHook)和 Server 上 cc-mgr daemon 的
 * 捕获钩子共用这一份。
 */

const READ_ONLY_BASH_COMMANDS: ReadonlySet<string> = new Set([
  'ls',
  'pwd',
  'cd',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'du',
  'df',
  'grep',
  'rg',
  'ag',
  'find',
  'fd',
  'tree',
  'which',
  'whereis',
  'type',
  'echo',
  'printf',
  'date',
  'whoami',
  'hostname',
  'uname',
  'ps',
  'sort',
  'uniq',
  'cut',
  'diff',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'true',
  'false',
]);

const FIND_WRITE_ACTIONS: ReadonlySet<string> = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

/** 白名单命令里能执行其它命令或写文件的参数; 命中即判定为写。 */
const WRITE_ARGS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  find: (args) => args.some((arg) => FIND_WRITE_ACTIONS.has(arg)),
  fd: (args) => args.some((arg) => arg.startsWith('--exec') || /^-[^-]*[xX]/.test(arg)),
  rg: (args) => args.some((arg) => arg.startsWith('--pre')),
  // 短选项可以合写(`-uo out`), 含 o 就当写。
  sort: (args) => args.some((arg) => arg.startsWith('--output') || /^-[^-]*o/.test(arg)),
  // `uniq in out` 的第二个位置参数是输出文件。
  uniq: (args) => args.filter((arg) => !arg.startsWith('-')).length > 1,
  tree: (args) => args.some((arg) => arg.startsWith('-o')),
};

/** `git <sub>` 只读子命令; 其它 git 子命令(checkout / commit / clean …)会动工作区。 */
const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'describe',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'shortlog',
]);

/** 输出重定向 / tee 都可能落盘, 出现即判定为写(哪怕首个词在只读表里)。 */
const WRITES_VIA_SHELL = /[<>]|\btee\b/;

function segmentIsReadOnly(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  const command = tokens[0];
  if (!command) return true; // 空段(如结尾的 `;`)不代表执行了什么
  const args = tokens.slice(1);
  if (command === 'git') {
    const sub = args.find((token) => !token.startsWith('-'));
    return (
      sub !== undefined &&
      READ_ONLY_GIT_SUBCOMMANDS.has(sub) &&
      !args.some((arg) => arg === '--output' || arg.startsWith('--output='))
    );
  }
  return READ_ONLY_BASH_COMMANDS.has(command) && !WRITE_ARGS[command]?.(args);
}

/**
 * 命令是否确定不写文件。非字符串 / 空命令 / 任一子命令认不出 → false(按会写处理)。
 */
export function isReadOnlyBashCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const text = command.trim();
  if (!text) return false;
  if (WRITES_VIA_SHELL.test(text)) return false;
  // 反引号 / $() 里可以藏任意命令, 拆不出来就别猜。
  if (text.includes('`') || text.includes('$(')) return false;
  return text
    .split(/&&|\|\||[;&|\n]/)
    .every((segment) => segmentIsReadOnly(segment));
}
