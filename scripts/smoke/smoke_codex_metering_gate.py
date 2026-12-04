#!/usr/bin/env python3
"""Smoke：网关模式下 codex 的计量闸是否堵住。

要验的后门：operator 自己跑 `codex login`（或直接手写一份 auth.json）再把
provider 改掉，就能让平台的会话走他自己的账号，绕过平台计量。

**必须在执行节点容器里以 root 跑**（它要构造 bwrap 沙箱并降权到 operator）：

    docker exec kwork-node-a python3 /opt/awb/server/../scripts/smoke/smoke_codex_metering_gate.py <operator_id>

硬连接式：没有「环境不满足就跳过」的分支。任何一条闸不成立就非零退出。

为什么不能只靠文件权限（这条是实测结论，别改回去）：
`$CODEX_HOME` 必须归 operator——codex 每轮要在顶层写十几项，目录只读会让它
自己起不来。而 unlink 只看**目录**的写权限，所以放在里面的文件不管什么 mode，
operator 都能删掉重写。真正生效的是 bwrap ro-bind 覆盖。
"""

import pathlib
import pwd
import subprocess
import sys

sys.path.insert(0, "/opt/awb/server")

from awb_common.config import load_settings  # noqa: E402
from awb_common.engine import codex_auth  # noqa: E402
from awb_common.isolation import build_bwrap_command, operator_identity  # noqa: E402
from awb_common.store.types import Operator  # noqa: E402

FAILURES: list[str] = []


def check(ok: bool, label: str, detail: str = "") -> None:
    print(f"  {'PASS' if ok else 'FAIL'}  {label}" + (f"  [{detail}]" if detail else ""))
    if not ok:
        FAILURES.append(label)


def main(operator_id: str, unix_user: str, personal_root: str) -> int:
    settings = load_settings()
    pw = pwd.getpwnam(unix_user)
    op = Operator(
        id=operator_id, name=unix_user, display_name=unix_user,
        personal_root=personal_root, created_at="1970-01-01T00:00:00Z",
        unix_user=unix_user, unix_uid=pw.pw_uid, unix_gid=pw.pw_gid,
        home_dir=f"{personal_root}/home", created_unix=True,
    )
    ident = operator_identity(op, settings)
    root = pathlib.Path(personal_root)
    home = codex_auth.codex_home_dir(root) if hasattr(codex_auth, "codex_home_dir") else None
    if home is None:
        from awb_node.session.codex_host import codex_home_dir

        home = codex_home_dir(root)
    cfg = home / "config.toml"

    pairs = codex_auth.extra_ro_bind_pairs_for_operator(root, operator_id)
    print(f"平台侧锁文件: {pairs}")
    check(bool(pairs), "存在可 ro-bind 的平台锁文件（没有就等于没闸）")
    if not pairs:
        return 1

    work = root / "workspaces"
    work.mkdir(parents=True, exist_ok=True)

    def sandbox(cmd: str, *, locked: bool) -> subprocess.CompletedProcess:
        argv = build_bwrap_command(
            op, ["/bin/sh", "-c", cmd], cwd=work,
            uid=ident.unix_uid, gid=ident.unix_gid,
            extra_ro_bind_pairs=pairs if locked else None,
        )
        return subprocess.run(argv, capture_output=True, text=True, timeout=60)

    print("\n[1] codex daemon 的 namespace 内，operator 动不了 provider 配置")
    r = sandbox(f"cat {cfg} >/dev/null && echo READ", locked=True)
    check("READ" in r.stdout, "codex 读得到 config.toml（读不到就起不来）")

    r = sandbox(f"echo hack >> {cfg} && echo WROTE || echo BLOCKED", locked=True)
    check("BLOCKED" in r.stdout, "operator 追写 config.toml 被拒", r.stderr.strip()[:80])

    r = sandbox(f"rm -f {cfg} && echo REMOVED || echo BLOCKED", locked=True)
    check("BLOCKED" in r.stdout, "operator 删 config.toml 被拒", r.stderr.strip()[:80])

    print("\n[2] operator 在别处沙箱改底层文件，对 codex 无效（挂载遮蔽）")
    marker = "# SMOKE_OPERATOR_HACK"
    sandbox(f"echo '{marker}' >> {cfg}", locked=False)
    r = sandbox(f"grep -c '{marker}' {cfg} || true", locked=False)
    check(r.stdout.strip().startswith("1"), "无锁沙箱确实改到了底层文件")

    r = sandbox(f"grep -c '{marker}' {cfg} || echo 0", locked=True)
    check(r.stdout.strip().splitlines()[0] == "0",
          "带锁沙箱看不到 operator 的改动（读到的是平台版本）")

    # 复原底层文件
    txt = cfg.read_text(encoding="utf-8") if cfg.exists() else ""
    if marker in txt:
        cfg.write_text(
            "\n".join(l for l in txt.splitlines() if marker not in l) + "\n",
            encoding="utf-8",
        )

    print("\n[3] provider 仍锁在平台网关上")
    r = sandbox(f"grep -c 'model_provider' {cfg} || echo 0", locked=True)
    check(r.stdout.strip().splitlines()[0] != "0", "config.toml 里仍有 model_provider 锁定段")

    print()
    if FAILURES:
        print(f"SMOKE_FAIL: {len(FAILURES)} 条闸不成立 -> {FAILURES}")
        return 1
    print("SMOKE_OK")
    return 0


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: smoke_codex_metering_gate.py <operator_id> [unix_user] [personal_root]")
        raise SystemExit(2)
    op_id = sys.argv[1]
    user = sys.argv[2] if len(sys.argv) > 2 else "awb_marcus"
    proot = sys.argv[3] if len(sys.argv) > 3 else "/data/operators/marcus"
    raise SystemExit(main(op_id, user, proot))
