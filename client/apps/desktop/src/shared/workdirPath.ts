/**
 * workdirPath — workdir 相对路径换算的纯字符串工具(renderer / main 共用)。
 * ---------------------------------------------------------------------------
 * 远程会话链路里「远端绝对路径 → workdir 相对 POSIX 路径」在多处需要:
 *   - main 的 chat-file 编排(fetch / stat 前算 relPath);
 *   - renderer 的目录 chip 点击(把目录定位进侧边栏文件浏览器需要 relPath)。
 * 单一实现避免两侧 Windows 归一 / `..` 拒绝 / `.` 段处理各自漂移。
 * 无 node:path 依赖,双环境可用;不触文件系统。
 *
 * AWB 会话 workdir 是逻辑名(`awb://default` / `default`),真实文件在 Server 上是
 * `/data/operators/<op>/workspaces/<name>/...`;SSH 项目 workdir 带 scheme
 * (`ssh://<host>/<dir>`),而工具输出里是那台机器上的裸绝对路径。chat 文件卡 /
 * 预览需要把两者都换回 workdir 相对路径再走远端 stat/download,本文件一并覆盖。
 */
// Modified by the Kwork project.

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;

/** 去掉路径里的 `.` 段(`/w/./a` → `/w/a`):renderer 的 join 会保留 `./` 前缀,
 *  不归一会让缓存 identity / file-service relPath 出现同路径两形态。 */
export function dropDotSegments(p: string): string {
  const isAbs = p.startsWith('/');
  const segs = p.split('/').filter((s) => s !== '.' && s !== '');
  return (isAbs ? '/' : '') + segs.join('/');
}

/**
 * AWB 会话 workdir → workspace 名。
 * 接受 `awb://default` / `awb://default/sub` / 纯 `default`。
 * 真 POSIX/Windows 绝对路径返回 null(交给原有前缀匹配)。
 */
export function parseAwbWorkspaceName(workdir: string | null | undefined): string | null {
  const raw = (workdir ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    const name = rest.split(/[/\\]/)[0] || '';
    return name || null;
  }
  // bare workspace name (no path separators, not a drive letter)
  if (!raw.includes('/') && !raw.includes('\\') && !WIN_ABS_RE.test(raw)) {
    return raw;
  }
  return null;
}

/**
 * AWB: Server 绝对路径 / 相对路径 → workspace 内相对路径。
 *   - `/data/operators/alice/workspaces/default/项目总结.md` + `default` → `项目总结.md`
 *   - `项目总结.md` + `default` → `项目总结.md` (已是相对)
 *   - 其它 workspace / 逃逸 / 非本 workspace → null
 */
export function toAwbWorkdirRel(workspaceName: string, absPath: string): string | null {
  const name = workspaceName.trim();
  if (!name || !absPath) return null;
  if (absPath.split(/[/\\]/).includes('..')) return null;

  // Normalize separators only first. dropDotSegments filters empty segments and
  // would collapse `awb://x` → `awb:/x`, so strip the scheme before that step.
  const raw = absPath.replace(/\\/g, '/');

  // resolveToolFilePath may join relative tool paths onto `awb://<name>` →
  // `awb://default/项目总结.md`. Strip that synthetic prefix back to rel.
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    const slash = rest.indexOf('/');
    if (slash < 0) return null; // bare awb://name root
    const ws = rest.slice(0, slash);
    if (ws !== name) return null;
    const rel = dropDotSegments(rest.slice(slash + 1));
    return rel.length > 0 && !rel.split('/').includes('..') ? rel.replace(/^\/+/, '') : null;
  }

  const a = dropDotSegments(raw);
  if (!a) return null;

  // Already a workspace-relative path (no leading slash / no drive letter).
  if (!a.startsWith('/') && !WIN_ABS_RE.test(a)) {
    return a.replace(/^\/+/, '') || null;
  }

  // Server layout: .../workspaces/<name>/<rel>
  // Prefer exact workspace-name segment match so we don't need the real data_dir.
  const marker = `/workspaces/${name}/`;
  const idx = a.indexOf(marker);
  if (idx >= 0) {
    const rel = a.slice(idx + marker.length);
    return rel.length > 0 && !rel.split('/').includes('..') ? rel : null;
  }
  // Exact workspace root itself is not a file chip target.
  const rootMarker = `/workspaces/${name}`;
  if (a === rootMarker || a === `${rootMarker}/`) return null;
  return null;
}

/**
 * SSH 项目 workdir(`ssh://<host>/<dir>`)→ 项目目录内相对路径。
 *
 * 会话存的 workingDir 带 scheme,而工具输出里的路径是那台机器上的裸绝对路径
 * (`/srv/app/a.txt`);resolveToolFilePath 也可能把相对路径 join 成
 * `ssh://<host>/srv/app/a.txt`。两种形态都收,host 不同则不认。
 */
export function toSshWorkdirRel(workdir: string, absPath: string): string | null {
  if (!workdir.startsWith('ssh://')) return null;
  const rest = workdir.slice('ssh://'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const host = rest.slice(0, slash);
  const root = rest.slice(slash);
  let target = absPath.replace(/\\/g, '/');
  if (target.startsWith('ssh://')) {
    const t = target.slice('ssh://'.length);
    const tSlash = t.indexOf('/');
    if (tSlash < 0 || t.slice(0, tSlash) !== host) return null;
    target = t.slice(tSlash);
  }
  return toWorkdirRelPosix(root, dropDotSegments(target));
}

/** POSIX:绝对路径 → workdir 相对路径;不在 workdir 内(含 workdir 自身)/
 *  `..` 逃逸 / 非绝对 → null。 */
export function toWorkdirRelPosix(workdir: string, absPath: string): string | null {
  if (!workdir.startsWith('/') || !absPath.startsWith('/')) return null;
  if (absPath.split('/').includes('..')) return null;
  const base = workdir.replace(/\/+$/, '');
  if (!absPath.startsWith(`${base}/`)) return null;
  const rel = absPath.slice(base.length + 1);
  return rel.length > 0 ? rel : null;
}

/**
 * 绝对路径 → workdir 相对路径(POSIX 分隔),不在 workdir 内 / `..` 逃逸 / 风格
 * 不匹配 → null。Windows 风格(device 被控端)按大小写不敏感前缀比较,输出仍
 * 统一 POSIX 分隔(file-browser 全链路的 relPath 约定)。`.` 段一律归一掉。
 *
 * AWB 逻辑 workdir(`awb://default` / 纯 workspace 名)额外识别 Server 上的
 * `/.../workspaces/<name>/...` 绝对路径,剥成 workspace 相对路径。
 */
export function toWorkdirRel(workdir: string, absPath: string): string | null {
  if (!workdir || !absPath) return null;
  const awbName = parseAwbWorkspaceName(workdir);
  if (awbName) {
    return toAwbWorkdirRel(awbName, absPath);
  }
  if (workdir.startsWith('ssh://')) {
    return toSshWorkdirRel(workdir, absPath);
  }
  if (workdir.startsWith('/')) {
    return toWorkdirRelPosix(workdir, dropDotSegments(absPath));
  }
  if (!WIN_ABS_RE.test(workdir) || !WIN_ABS_RE.test(absPath)) return null;
  const w = workdir.replace(/\\/g, '/').replace(/\/+$/, '');
  const a = dropDotSegments(absPath.replace(/\\/g, '/'));
  if (a.split('/').includes('..')) return null;
  if (!a.toLowerCase().startsWith(`${w.toLowerCase()}/`)) return null;
  const rel = a.slice(w.length + 1);
  return rel.length > 0 ? rel : null;
}
