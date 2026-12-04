#!/usr/bin/env python3
"""L3 走查：SSH 项目的结构操作，走真 Server RPC。

补上次没跑到的那段缝：桌面 → Server `ssh_fs_*` RPC → helper daemon → 真 SFTP 靶机。
每一步都用 `docker exec` 到靶机上独立核对文件系统，不用被验的代码自证。

用法（在有 docker、能连 CP 的机器上）：
    python3 ssh_l3_walkthrough.py --cp-url http://192.0.2.11:8788 \
        --container kwork-sshd-lab --admin-token admin-docker-token

覆盖：
  W1  新建文件夹          ssh_fs_mkdir
  W2  新建文件(空写)      ssh_fs_write
  W3  列目录看得见        ssh_fs_list
  W4  改名                ssh_fs_rename   (旧名消失、新名出现、内容逐字节不变)
  W5  改名撞名被拒        ssh_fs_rename   (目标已存在 → 拒绝且两边都不动)
  W6  删除文件            ssh_fs_delete
  W7  非空目录拒删        ssh_fs_delete   (内容保留)
  W8  空目录可删          ssh_fs_delete
  W9  特殊文件(FIFO)拒删  ssh_fs_delete
  W10 编辑器覆盖保存      ssh_fs_write    (不挂闸的那条)
  G1  关闸:mkdir/rename/delete 全 403 ssh_upload_disabled
  G2  关闸:ssh_fs_write 仍可用
  G3  开闸:三项恢复
"""

from __future__ import annotations

import argparse
import json
import subprocess
import time
import sys
import urllib.error
import urllib.request

PASS, FAIL = "PASS", "FAIL"
results: list[tuple[str, str, str]] = []
HOST_ID = "sshwalk-target"
ROOT = "/home/sshtest/l3walk"
#: 执行节点容器名(lab compose 里的服务名)。清靶机指纹时要进它里面动 operator 的 known_hosts。
NODE_CONTAINER = "kwork-node-a"


def record(item: str, ok: bool, evidence: str) -> None:
    results.append((item, PASS if ok else FAIL, evidence))
    print(f"[{PASS if ok else FAIL}] {item} :: {evidence}", flush=True)


def http(url: str, payload: dict | None = None, token: str | None = None) -> tuple[int, dict]:
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status, json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        try:
            return e.code, json.loads(body or "{}")
        except ValueError:
            return e.code, {"raw": body}


def sh(cmd: list[str]) -> tuple[int, str]:
    p = subprocess.run(cmd, capture_output=True, text=True)
    return p.returncode, (p.stdout + p.stderr).strip()


def target(container: str, script: str) -> tuple[int, str]:
    return sh(["docker", "exec", "-u", "sshtest", container, "sh", "-c", script])


class Node:
    def __init__(self, url: str, token: str) -> None:
        self.url, self.token = url.rstrip("/"), token

    def rpc(self, method: str, params: dict | None = None) -> dict:
        status, body = http(
            f"{self.url}/rpc",
            {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
            self.token,
        )
        return {"_status": status, **body}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cp-url", required=True)
    ap.add_argument("--user", default="marcus")
    ap.add_argument("--password", default="123456Aa")
    ap.add_argument("--admin-token", default="admin-docker-token")
    ap.add_argument("--container", default="kwork-sshd-lab")
    ap.add_argument("--skip-gate", action="store_true")
    args = ap.parse_args()

    cp = args.cp_url.rstrip("/")
    status, login = http(
        f"{cp}/auth/login", {"username": args.user, "password": args.password}
    )
    if status != 200:
        print(f"login failed: {status} {login}")
        return 2
    result = login.get("result") or login
    node_url = str((result.get("node") or {}).get("url") or "")
    node_token = str(result.get("node_token") or "")
    if not node_url or not node_token:
        print(f"login gave no node/token: {json.dumps(login)[:400]}")
        return 2
    n = Node(node_url, node_token)
    print(f"# logged in as {args.user}, node={node_url}")

    # ── 登记靶机为 SSH 主机 ────────────────────────────────────────────
    #
    # 靶机每次 `--build` 都会重新生成 host key(openssh-server 装完 ssh-keygen -A),
    # 所以上一次走查留下的 known_hosts 指纹必然过期,`ssh_host_add` 会以
    # "host key changed; refusing to connect (potential MITM)" 400 失败。
    # 那是 TOFU 在正常工作,不是靶机有问题——但这个失败信息看起来像配置错误,
    # 很容易被当成产品 bug 查半天。所以这里认这个错、只清 kwork-sshd-lab
    # 两条指纹再重试一次，其它主机的指纹一个都不动。
    def clear_stale_fingerprints() -> None:
        script = (
            "python3 - <<'EOF'\n"
            "import json, os, glob\n"
            "for p in glob.glob('/data/operators/*/home/.ssh/known_hosts.json'):\n"
            "    try:\n"
            "        st = os.stat(p); d = json.load(open(p))\n"
            "    except Exception:\n"
            "        continue\n"
            "    keep = {k: v for k, v in d.items() if not k.startswith('kwork-sshd-lab')}\n"
            "    if len(keep) == len(d):\n"
            "        continue\n"
            "    open(p, 'w').write(json.dumps(keep, indent=2))\n"
            "    os.chown(p, st.st_uid, st.st_gid); os.chmod(p, 0o600)\n"
            "EOF"
        )
        rc, out = sh(["docker", "exec", NODE_CONTAINER, "sh", "-c", script])
        print(f"# cleared stale target fingerprints (rc={rc}) {out[:120]}")

    def add_host() -> dict:
        return n.rpc(
            "ssh_host_add",
            {
                "id": HOST_ID,
                "host": "kwork-sshd-lab",
                "port": 22,
                "user": "sshtest",
                "auth": "password",
                "secret": "sshtest123",
            },
        )

    hosts = n.rpc("ssh_host_list", {}).get("result") or {}
    have = {h.get("id") for h in (hosts.get("hosts") or [])}
    if HOST_ID in have:
        print(f"# ssh host {HOST_ID} already present")
    else:
        r = add_host()
        if not (r.get("_status") == 200 and r.get("error") is None):
            detail = json.dumps(r.get("error") or {})
            if "host key" in detail and "changed" in detail:
                clear_stale_fingerprints()
                r = add_host()
                detail = json.dumps(r.get("error") or {}) if r.get("error") else "ok"
            print(f"# ssh_host_add -> {r.get('_status')} {detail[:160]}")
        else:
            print(f"# ssh_host_add -> 200 ok")

    target(args.container, f"rm -rf {ROOT} && mkdir -p {ROOT}")

    def fs(method: str, **params) -> dict:
        return n.rpc(method, {"host": HOST_ID, **params})

    def ok(r: dict) -> bool:
        return r.get("_status") == 200 and "result" in r and r.get("error") is None

    def err_code(r: dict) -> str:
        # Node RPC errors come back flat: {"error": "<message>", "code": "<code>"}.
        # Fall back to the message so a failure is never reported as an empty string.
        e = r.get("error")
        if isinstance(e, dict):
            return str(e.get("code") or e.get("message") or "")
        return str(r.get("code") or e or "")

    # ── 平台开关:先把状态摆正,再跑功能项 ─────────────────────────────
    #
    # 这些功能项除 ssh_fs_write 外全挂在闸后面,闸没开它们必然全红——那是环境
    # 没准备好,不是代码坏了。开关是异步下发到节点的,不等 applied 就测又是一批
    # 假失败。走查结束把原值放回,别留给下一个会话。
    def settings_get() -> dict:
        _, body = http(
            f"{cp}/rpc",
            {"method": "admin_platform_settings_get", "params": {}},
            args.admin_token,
        )
        return body.get("result") or {}

    def ssh_enabled() -> bool | None:
        return (settings_get().get("upload") or {}).get("ssh_enabled")

    def set_switch(enabled: bool, timeout: float = 90.0) -> bool:
        st, body = http(
            f"{cp}/rpc",
            {
                "method": "admin_platform_settings_set",
                "params": {"upload_ssh_enabled": enabled},
            },
            args.admin_token,
        )
        if st != 200:
            raise RuntimeError(f"settings_set failed: {st} {json.dumps(body)[:200]}")
        deadline = time.time() + timeout
        while time.time() < deadline:
            if (settings_get().get("sync") or {}).get("all_applied"):
                return True
            time.sleep(1.5)
        return False

    original_switch = ssh_enabled()
    print(f"# original upload.ssh_enabled = {original_switch}")
    if not set_switch(True):
        print("# FATAL: 平台开关 90s 内没下发到节点,功能项不可信,中止")
        return 3
    print("# upload.ssh_enabled -> True (已 applied)")

    # ── W1 新建文件夹 ─────────────────────────────────────────────────
    r = fs("ssh_fs_mkdir", path=f"{ROOT}/newdir")
    rc, _ = target(args.container, f"[ -d {ROOT}/newdir ] && echo yes")
    record("W1 新建文件夹", ok(r) and rc == 0, f"rpc_ok={ok(r)} 靶机目录={'yes' if rc == 0 else 'no'}")

    # ── W2 新建文件(空写) ─────────────────────────────────────────────
    r = fs("ssh_fs_write", path=f"{ROOT}/newdir/empty.txt", content="")
    _, out = target(args.container, f"stat -c %s {ROOT}/newdir/empty.txt 2>/dev/null")
    record("W2 新建空文件", ok(r) and out.strip() == "0", f"rpc_ok={ok(r)} 靶机 size={out.strip()!r}")

    # ── W3 列目录看得见 ───────────────────────────────────────────────
    r = fs("ssh_fs_list", path=f"{ROOT}/newdir")
    entries = sorted(e["name"] for e in ((r.get("result") or {}).get("entries") or []))
    record("W3 列目录看见新建项", ok(r) and "empty.txt" in entries, f"entries={entries}")

    # ── W4 改名 ───────────────────────────────────────────────────────
    payload = "L3-RENAME-PAYLOAD\n第二行\n"
    fs("ssh_fs_write", path=f"{ROOT}/to-rename.txt", content=payload)
    r = fs("ssh_fs_rename", path=f"{ROOT}/to-rename.txt", to=f"{ROOT}/renamed.txt")
    rc_new, _ = target(args.container, f"[ -f {ROOT}/renamed.txt ] && echo yes")
    _, old = target(args.container, f"[ -e {ROOT}/to-rename.txt ] && echo yes || echo no")
    _, content = target(args.container, f"cat {ROOT}/renamed.txt")
    record(
        "W4 改名(旧名消失/新名在/内容不变)",
        ok(r) and rc_new == 0 and old.strip() == "no" and content == payload.strip(),
        f"rpc_ok={ok(r)} 新={'yes' if rc_new == 0 else 'no'} 旧={old.strip()} 内容一致={content == payload.strip()}",
    )

    # ── W5 改名撞名被拒 ───────────────────────────────────────────────
    fs("ssh_fs_write", path=f"{ROOT}/keep.txt", content="KEEP")
    r = fs("ssh_fs_rename", path=f"{ROOT}/renamed.txt", to=f"{ROOT}/keep.txt")
    _, out = target(
        args.container,
        f"cat {ROOT}/keep.txt; grep -c 'L3-RENAME-PAYLOAD' {ROOT}/renamed.txt",
    )
    keep_ok = "KEEP" in out
    src_ok = out.strip().endswith("1")
    record(
        "W5 改名撞名被拒且两边未动",
        (not ok(r)) and keep_ok and src_ok,
        f"rpc_ok={ok(r)} err={err_code(r)!r} 目标完好={keep_ok} 源仍在={src_ok}",
    )

    # ── W6 删除文件 ───────────────────────────────────────────────────
    r = fs("ssh_fs_delete", path=f"{ROOT}/keep.txt")
    _, out = target(args.container, f"[ -e {ROOT}/keep.txt ] && echo yes || echo no")
    record("W6 删除文件", ok(r) and out.strip() == "no", f"rpc_ok={ok(r)} 仍存在={out.strip()}")

    # ── W7 非空目录拒删 ───────────────────────────────────────────────
    target(args.container, f"mkdir -p {ROOT}/full && echo x > {ROOT}/full/a.txt")
    r = fs("ssh_fs_delete", path=f"{ROOT}/full")
    _, out = target(args.container, f"[ -f {ROOT}/full/a.txt ] && echo kept || echo gone")
    record(
        "W7 非空目录拒删且内容保留",
        (not ok(r)) and out.strip() == "kept",
        f"rpc_ok={ok(r)} err={err_code(r)!r} 内容={out.strip()}",
    )

    # ── W8 空目录可删 ─────────────────────────────────────────────────
    d1 = fs("ssh_fs_delete", path=f"{ROOT}/full/a.txt")
    d2 = fs("ssh_fs_delete", path=f"{ROOT}/full")
    _, out = target(args.container, f"[ -d {ROOT}/full ] && echo yes || echo no")
    record(
        "W8 空目录可删",
        ok(d1) and ok(d2) and out.strip() == "no",
        f"删文件={ok(d1)} 删目录={ok(d2)} 仍存在={out.strip()}",
    )

    # ── W9 特殊文件拒删 ───────────────────────────────────────────────
    target(args.container, f"mkfifo {ROOT}/pipe 2>/dev/null; true")
    r = fs("ssh_fs_delete", path=f"{ROOT}/pipe")
    _, out = target(args.container, f"[ -p {ROOT}/pipe ] && echo kept || echo gone")
    record(
        "W9 特殊文件被拒且未被动过",
        (not ok(r)) and out.strip() == "kept",
        f"err={err_code(r)!r} 靶机={out.strip()}",
    )
    target(args.container, f"rm -f {ROOT}/pipe")

    # ── W10 编辑器覆盖保存(不挂闸) ───────────────────────────────────
    fs("ssh_fs_write", path=f"{ROOT}/editor.txt", content="v1\n")
    r = fs("ssh_fs_write", path=f"{ROOT}/editor.txt", content="v2\n")
    _, out = target(args.container, f"cat {ROOT}/editor.txt")
    record("W10 编辑器覆盖保存", ok(r) and out.strip() == "v2", f"rpc_ok={ok(r)} 内容={out.strip()!r}")

    # ── 平台开关 ──────────────────────────────────────────────────────
    if not args.skip_gate:
        # 关闸:三项必须被 403 挡下,且远端一个字节都不能变。
        if not set_switch(False):
            record("G1 关闸后 mkdir/rename/delete 全被拒且远端无变化", False, "开关未下发")
            record("G2 关闸时编辑器保存仍可用", False, "开关未下发")
        else:
            mk = fs("ssh_fs_mkdir", path=f"{ROOT}/gated-dir")
            rn = fs("ssh_fs_rename", path=f"{ROOT}/renamed.txt", to=f"{ROOT}/gated.txt")
            dl = fs("ssh_fs_delete", path=f"{ROOT}/renamed.txt")
            codes = [err_code(x) for x in (mk, rn, dl)]
            _, out = target(
                args.container,
                f"[ -d {ROOT}/gated-dir ] && echo dir_created || echo no_dir; "
                f"[ -f {ROOT}/renamed.txt ] && echo src_kept || echo src_gone",
            )
            blocked = all("ssh_upload_disabled" in c for c in codes)
            untouched = "no_dir" in out and "src_kept" in out
            record(
                "G1 关闸后 mkdir/rename/delete 全被拒且远端无变化",
                blocked and untouched,
                f"codes={[c[:34] for c in codes]} 靶机={out.replace(chr(10), ' / ')}",
            )

            w = fs("ssh_fs_write", path=f"{ROOT}/editor-gate.txt", content="still-writable")
            _, out2 = target(args.container, f"cat {ROOT}/editor-gate.txt 2>/dev/null")
            record(
                "G2 关闸时编辑器保存仍可用",
                ok(w) and out2.strip() == "still-writable",
                f"rpc_ok={ok(w)} 内容={out2.strip()!r}",
            )

        # 开闸:三项恢复。重开闸后 renamed.txt 仍在(W4 建的那份没被删)。
        if not set_switch(True):
            record("G3 开闸后三项恢复", False, "开关未下发")
        else:
            mk2 = fs("ssh_fs_mkdir", path=f"{ROOT}/gated-dir")
            rn2 = fs("ssh_fs_rename", path=f"{ROOT}/renamed.txt", to=f"{ROOT}/gated.txt")
            dl2 = fs("ssh_fs_delete", path=f"{ROOT}/gated.txt")
            _, out3 = target(
                args.container,
                f"[ -d {ROOT}/gated-dir ] && echo dir_ok || echo dir_missing; "
                f"[ -e {ROOT}/gated.txt ] && echo still || echo deleted; "
                f"[ -e {ROOT}/renamed.txt ] && echo src_still || echo src_moved",
            )
            record(
                "G3 开闸后三项恢复",
                ok(mk2) and ok(rn2) and ok(dl2)
                and "dir_ok" in out3 and "deleted" in out3 and "src_moved" in out3,
                f"mkdir={ok(mk2)} rename={ok(rn2)} delete={ok(dl2)} "
                f"靶机={out3.replace(chr(10), ' / ')}",
            )

    # 这是共享平台设置,走查用完按原值放回,别留给下一个会话。
    if original_switch is not None:
        set_switch(bool(original_switch))
        print(f"# restored upload.ssh_enabled = {ssh_enabled()}")

    failed = [r for r in results if r[1] == FAIL]
    print("\n==== L3 走查汇总 ====")
    for item, verdict, _ in results:
        print(f"{verdict}  {item}")
    print(f"\n{len(results) - len(failed)}/{len(results)} 通过")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
