import type Database from 'better-sqlite3';

/**
 * 0100 — 把终端页签从「按会话」搬到「按工作区」。
 *
 * 背景：终端原来存在 right_sidebar_tabs，键是 session_id（上游 Cindy 的形态 ——
 * 它的终端跑在用户本机、成本随会话走）。Kwork 的终端跑在 Server 上，成本落在
 * 工作区这一层，于是形成了两个可见的坏行为：
 *   - 同一台机器的两条 shell 分属两个对话，互相看不见；
 *   - 在 A 项目开终端会把 B 项目（同一账号）的终端挤掉。
 * 本迁移把存量的终端行按 session.working_dir + remote_host_id 归到工作区下。
 *
 * 三个必须处理的情形：
 *   1. **同一工作区的多个对话各自开着终端** → 合并成一组。合并后 position 会撞，
 *      这里按发现顺序重新编号；active 只能留一个（取第一个遇到的真 active，其余清掉）。
 *   2. **working_dir 算不出工作区**（本机路径、空串、老数据）→ 该行无处安放，
 *      直接删除。这些终端在旧版里也只在那个对话下可见，丢掉不损失用户能理解的东西。
 *   3. **id 直接复用** —— 会话内唯一，跨表也不冲突，省掉一层映射。
 *
 * ⚠ 键的算法在这里**有意内联一份**，不 import shared/terminalWorkspace：生产
 * Electron 以 raw CommonJS require() 加载本脚本，不能带 ESM import。这也符合迁移
 * 脚本的惯例 —— 它固化的就是「0100 这一刻」的判定，后续判据演进不该回溯改动历史
 * 迁移的行为。那份判据若有变（比如 SSH 改成按主机分组），新迁移里再体现。
 *
 * ⚠ 必须保持 CommonJS（function + module.exports），见 0091 的同类说明。
 */

/** `awb://<name>[/...]` → `awb://<name>`；worktree 子树归回父工作区。 */
function awbWorkspaceKey(workdir: string): string | null {
  if (workdir.startsWith('awb://')) {
    const rest = workdir.slice('awb://'.length).replace(/^\/+/, '');
    const name = rest.split(/[/\\]/)[0] || '';
    return name ? `awb://${name}` : null;
  }
  // 裸工作区名（无分隔符、非盘符）—— 与 parseAwbWorkspaceName 同口径。
  if (!workdir.includes('/') && !workdir.includes('\\') && !/^[A-Za-z]:[\\/]/.test(workdir)) {
    return `awb://${workdir}`;
  }
  return null;
}

/** `ssh://<host>/<dir>` → 归一后的整串；尾斜杠去掉，使同一项目只有一个键。 */
function sshWorkspaceKey(workdir: string): string | null {
  const rest = workdir.slice('ssh://'.length);
  const slash = rest.indexOf('/');
  const host = (slash < 0 ? rest : rest.slice(0, slash)).trim();
  if (!host) return null;
  const dir = slash < 0 ? '/' : rest.slice(slash).replace(/\/+$/, '') || '/';
  return `ssh://${host}${dir}`;
}

/** 与 `shared/awbProfile.ts` 的 buildSshProjectWorkingDir 同口径。 */
function buildSshProjectWorkingDir(host: string, dir: string): string {
  const abs = dir.startsWith('/') ? dir.replace(/\/+$/, '') : `/${dir}`;
  return `ssh://${host}${abs || '/'}`;
}

/**
 * 与 `shared/awbProfile.ts` 的 reconstructSshProjectWorkingDir 同口径，恢复旧 SSH 裸路径。
 * canonical SSH 优先使用 URI 自带的 host；AWB、本机和 device-link 裸路径不会被误重建。
 */
function reconstructSshProjectWorkingDir(
  workingDir: string | null | undefined,
  remoteHostId: string | null | undefined,
): string | null {
  const raw = (workingDir ?? '').trim();
  if (raw.startsWith('ssh://')) return sshWorkspaceKey(raw);

  const host = (remoteHostId ?? '').trim();
  if (!host || host === 'awb') return null;
  const dir = raw.replace(/\\/g, '/');
  if (!dir || dir.startsWith('awb://') || dir.startsWith('ssh://') || !dir.startsWith('/')) {
    return null;
  }
  return buildSshProjectWorkingDir(host, dir.replace(/\/+$/, '') || '/');
}

/**
 * session identity → 工作区键。算不出返回 null（调用方删掉该行）。
 * 与 `shared/terminalWorkspace.ts` 的 resolveTerminalWorkspace 及
 * `shared/awbProfile.ts` 的 SSH reconstruct/build 判据一致。
 */
function resolveWorkspaceKey(
  workdir: string | null | undefined,
  remoteHostId: string | null | undefined,
): string | null {
  const raw = (workdir ?? '').trim();
  if (!raw) return null;
  const ssh = reconstructSshProjectWorkingDir(raw, remoteHostId);
  if (ssh) return ssh;
  return awbWorkspaceKey(raw);
}

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
    .get(name) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function run(db: Database.Database): void {
  if (!tableExists(db, 'workspace_terminal_tabs') || !tableExists(db, 'right_sidebar_tabs')) {
    return;
  }

  const legacy = db
    .prepare(
      `SELECT t.id, t.state, t.is_active, t.created_at, t.updated_at,
              s.working_dir, s.remote_host_id
         FROM right_sidebar_tabs t
         LEFT JOIN sessions s ON s.id = t.session_id
        WHERE t.kind = 'terminal'`,
    )
    .all() as Array<{
    id: string;
    state: string;
    is_active: number;
    created_at: number;
    updated_at: number;
    working_dir: string | null;
    remote_host_id: string | null;
  }>;
  if (legacy.length === 0) return;

  const insert = db.prepare(
    `INSERT INTO workspace_terminal_tabs
       (id, workspace_key, position, is_active, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  );
  const dropRow = db.prepare(`DELETE FROM right_sidebar_tabs WHERE id = ?`);

  // 每个工作区各自编号 + 各自只留一个 active。
  const nextPosition = new Map<string, number>();
  const sawActive = new Set<string>();

  for (const row of legacy) {
    const key = resolveWorkspaceKey(row.working_dir, row.remote_host_id);
    if (!key) {
      // 归不到工作区（本机路径 / 会话已删 / 空 workdir）—— 旧形态下它也只在那个
      // 对话里可见，随本次改造一并退场。
      dropRow.run(row.id);
      continue;
    }
    const position = nextPosition.get(key) ?? 0;
    nextPosition.set(key, position + 1);
    const isActive = row.is_active === 1 && !sawActive.has(key);
    if (isActive) sawActive.add(key);
    insert.run(
      row.id,
      key,
      position,
      isActive ? 1 : 0,
      row.state ?? '{}',
      row.created_at,
      row.updated_at,
    );
    dropRow.run(row.id);
  }
}

module.exports = { run };
