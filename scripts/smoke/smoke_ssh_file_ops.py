#!/usr/bin/env python3
"""SSH 文件操作端到端走查 —— 驱动真实 helper daemon 打真实 SSH 靶机。

用法（在跑着靶机的机器上）：
    python3 ssh_file_ops_walkthrough.py --bundle /path/kwork-ssh.cjs \
        --container kwork-sshd-lab --port 2222

它起一个真的 kwork-ssh.cjs --serve daemon（unix socket，per-operator 那套
NDJSON 协议），按线协议发 fs_* 请求，每一步都用 `docker exec` 到靶机上独立核对
文件系统状态——不用被验的代码自证。

覆盖：新建目录 / 写文件（特殊字符逐字节）/ 读回 / 改名 / 删除 / 非空目录拒绝 /
空目录删除 / 改名撞名拒绝 / 特殊文件拒绝 / 编辑器覆盖保存 / SFTP 超时预算。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time

PASS = "PASS"
FAIL = "FAIL"

results: list[tuple[str, str, str]] = []


def record(item: str, ok: bool, evidence: str) -> None:
    results.append((item, PASS if ok else FAIL, evidence))
    print(f"[{PASS if ok else FAIL}] {item} :: {evidence}", flush=True)


def sh(cmd: list[str]) -> tuple[int, str]:
    proc = subprocess.run(cmd, capture_output=True, text=True)
    return proc.returncode, (proc.stdout + proc.stderr).strip()


class Daemon:
    """NDJSON over unix socket — the same protocol the Server speaks."""

    def __init__(self, socket_path: str) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(socket_path)
        self.sock.settimeout(120)
        self.buf = b""
        self.next_id = 0

    def call(self, op: str, args: dict, timeout_ms: int | None = None) -> dict:
        self.next_id += 1
        req: dict = {"id": self.next_id, "op": op, "args": args}
        if timeout_ms is not None:
            req["timeout_ms"] = timeout_ms
        self.sock.sendall((json.dumps(req) + "\n").encode())
        while True:
            line = self._read_line()
            msg = json.loads(line)
            if msg.get("push"):
                continue
            if msg.get("id") == self.next_id:
                return msg

    def _read_line(self) -> str:
        while b"\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("daemon closed the socket")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return line.decode("utf-8")


def wait_for_socket(path: str, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if os.path.exists(path):
            return
        time.sleep(0.1)
    raise RuntimeError(f"daemon socket never appeared: {path}")


def target_sh(container: str, script: str, user: str = "sshtest") -> tuple[int, str]:
    # 以 sshtest 身份跑:默认 root 建出来的目录 sshtest 写不进去,会把「权限」
    # 误报成功能坏了。
    return sh(["docker", "exec", "-u", user, container, "sh", "-c", script])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bundle", required=True)
    ap.add_argument("--container", default="kwork-sshd-lab")
    ap.add_argument("--port", type=int, default=2222)
    ap.add_argument("--user", default="sshtest")
    ap.add_argument("--password", default="sshtest123")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    home = tempfile.mkdtemp(prefix="sshwalk-")
    sshdir = os.path.join(home, ".ssh")
    os.makedirs(os.path.join(sshdir, "keys"), mode=0o700)

    host_id = "sshwalk-target"
    with open(os.path.join(sshdir, "hosts.json"), "w") as fh:
        json.dump(
            [
                {
                    "id": host_id,
                    "host": "127.0.0.1",
                    "port": args.port,
                    "user": args.user,
                    "auth": "password",
                }
            ],
            fh,
        )
    digest = hashlib.sha1(host_id.encode()).hexdigest()[:16]
    with open(os.path.join(sshdir, "keys", f"id-{digest}"), "w") as fh:
        fh.write(args.password)
    os.chmod(os.path.join(sshdir, "keys", f"id-{digest}"), 0o600)

    sock_path = os.path.join(home, "helper.sock")
    proc = subprocess.Popen(
        [
            "node",
            args.bundle,
            "--serve",
            "--socket",
            sock_path,
            "--home",
            home,
            "--idle-exit-ms",
            "0",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    root = "/home/sshtest/walk"
    try:
        wait_for_socket(sock_path)
        d = Daemon(sock_path)

        # 干净的起点:靶机上先清一次。
        target_sh(args.container, f"rm -rf {root} && mkdir -p {root}")

        # ── W1 新建目录 ────────────────────────────────────────────────
        r = d.call("fs_mkdir", {"host": host_id, "path": f"{root}/newdir"})
        rc, _ = target_sh(args.container, f"[ -d {root}/newdir ] && echo yes")
        record(
            "W1 新建目录",
            r.get("ok") and rc == 0,
            f"ok={r.get('ok')} 靶机目录存在={'yes' if rc == 0 else 'no'} raw={r}",
        )

        # ── W2 新建文件(编辑器那路 fs_write 写空内容) ─────────────────
        r = d.call("fs_write", {"host": host_id, "path": f"{root}/newdir/empty.txt", "content": ""})
        rc, out = target_sh(args.container, f"stat -c %s {root}/newdir/empty.txt 2>/dev/null")
        record(
            "W2 新建空文件",
            r.get("ok") and out.strip() == "0",
            f"ok={r.get('ok')} 靶机 size={out.strip()!r}",
        )

        # ── W3 写特殊字符内容,逐字节比对 ───────────────────────────────
        tricky = "quote'\"\n$HOME `id` \\backslash\\ 中文 🙂\tend"
        want_md5 = hashlib.md5(tricky.encode()).hexdigest()
        r = d.call("fs_write", {"host": host_id, "path": f"{root}/tricky.txt", "content": tricky})
        rc, out = target_sh(args.container, f"md5sum {root}/tricky.txt | cut -d' ' -f1")
        got = out.strip().split("\n")[-1].strip()
        record(
            "W3 写特殊字符逐字节一致",
            r.get("ok") and got == want_md5,
            f"期望 md5={want_md5[:12]} 靶机={got[:12]}",
        )

        # ── W4 读回 ────────────────────────────────────────────────────
        r = d.call("fs_read", {"host": host_id, "path": f"{root}/tricky.txt"})
        content = (r.get("data") or {}).get("content")
        record(
            "W4 读回内容一致",
            r.get("ok") and content == tricky,
            f"ok={r.get('ok')} 长度 期望{len(tricky)} 实得{len(content) if content is not None else 'N/A'}",
        )

        # ── W5 列目录能看见 ────────────────────────────────────────────
        r = d.call("fs_list", {"host": host_id, "path": root})
        names = sorted(e["name"] for e in ((r.get("data") or {}).get("entries") or []))
        record(
            "W5 列目录看见新建项",
            r.get("ok") and "tricky.txt" in names and "newdir" in names,
            f"entries={names}",
        )

        # ── W6 改名 ────────────────────────────────────────────────────
        r = d.call(
            "fs_rename",
            {"host": host_id, "path": f"{root}/tricky.txt", "to": f"{root}/renamed.txt"},
        )
        rc_new, _ = target_sh(args.container, f"[ -f {root}/renamed.txt ] && echo yes")
        _, old_out = target_sh(args.container, f"[ -e {root}/tricky.txt ] && echo yes || echo no")
        record(
            "W6 改名(旧名消失/新名出现)",
            r.get("ok") and rc_new == 0 and old_out.strip() == "no",
            f"ok={r.get('ok')} 新名存在={'yes' if rc_new == 0 else 'no'} 旧名={old_out.strip()}",
        )

        # ── W7 改名撞名拒绝,两边都不动 ─────────────────────────────────
        d.call("fs_write", {"host": host_id, "path": f"{root}/keep.txt", "content": "KEEP"})
        r = d.call(
            "fs_rename",
            {"host": host_id, "path": f"{root}/renamed.txt", "to": f"{root}/keep.txt"},
        )
        rc, out = target_sh(args.container, f"cat {root}/keep.txt; md5sum {root}/renamed.txt | cut -d' ' -f1")
        keep_intact = "KEEP" in out
        src_still = hashlib.md5(tricky.encode()).hexdigest() in out
        record(
            "W7 改名撞名被拒且原文件未动",
            (not r.get("ok")) and keep_intact and src_still,
            f"ok={r.get('ok')} msg={r.get('message')!r} 目标完好={keep_intact} 源仍={src_still}",
        )

        # ── W8 删除文件 ────────────────────────────────────────────────
        r = d.call("fs_delete", {"host": host_id, "path": f"{root}/keep.txt"})
        rc, out = target_sh(args.container, f"[ -e {root}/keep.txt ] && echo yes || echo no")
        record(
            "W8 删除文件",
            r.get("ok") and out.strip() == "no",
            f"ok={r.get('ok')} 仍存在={out.strip()}",
        )

        # ── W9 非空目录拒绝删除 ────────────────────────────────────────
        target_sh(args.container, f"mkdir -p {root}/full && echo x > {root}/full/a.txt")
        r = d.call("fs_delete", {"host": host_id, "path": f"{root}/full"})
        rc, out = target_sh(args.container, f"[ -f {root}/full/a.txt ] && echo kept || echo gone")
        record(
            "W9 非空目录拒绝删除且内容保留",
            (not r.get("ok")) and "kept" in out,
            f"ok={r.get('ok')} msg={r.get('message')!r} 内容={out.strip()}",
        )

        # ── W10 空目录删除 ─────────────────────────────────────────────
        r = d.call("fs_delete", {"host": host_id, "path": f"{root}/full/a.txt"})
        r2 = d.call("fs_delete", {"host": host_id, "path": f"{root}/full"})
        rc, out = target_sh(args.container, f"[ -d {root}/full ] && echo yes || echo no")
        record(
            "W10 空目录可删",
            r.get("ok") and r2.get("ok") and out.strip() == "no",
            f"删文件ok={r.get('ok')} 删目录ok={r2.get('ok')} 仍存在={out.strip()}",
        )

        # ── W11 特殊文件(FIFO)拒绝 ─────────────────────────────────────
        target_sh(args.container, f"mkfifo {root}/pipe 2>/dev/null; true")
        r_ren = d.call("fs_rename", {"host": host_id, "path": f"{root}/pipe", "to": f"{root}/pipe2"})
        r_del = d.call("fs_delete", {"host": host_id, "path": f"{root}/pipe"})
        rc, out = target_sh(args.container, f"[ -p {root}/pipe ] && echo kept || echo gone")
        record(
            "W11 特殊文件被拒且未被动过",
            (not r_ren.get("ok")) and (not r_del.get("ok")) and "kept" in out,
            f"rename={r_ren.get('message')!r} delete={r_del.get('message')!r} 靶机={out.strip()}",
        )
        target_sh(args.container, f"rm -f {root}/pipe")

        # ── W12 编辑器覆盖保存仍可用(不挂闸的那条) ────────────────────
        d.call("fs_write", {"host": host_id, "path": f"{root}/editor.txt", "content": "v1\n"})
        r = d.call("fs_write", {"host": host_id, "path": f"{root}/editor.txt", "content": "v2\n"})
        rc, out = target_sh(args.container, f"cat {root}/editor.txt")
        record(
            "W12 编辑器覆盖保存",
            r.get("ok") and out.strip() == "v2",
            f"ok={r.get('ok')} 靶机内容={out.strip()!r}",
        )

        # ── W13 SFTP 预算:极小 timeout 必须被真正兑现 ──────────────────
        big = "x" * (400 * 1024)
        d.call("fs_write", {"host": host_id, "path": f"{root}/big.bin", "content": big})
        t0 = time.time()
        r = d.call(
            "fs_read_chunk",
            {"host": host_id, "path": f"{root}/big.bin", "offset": 0, "length": 1024},
            timeout_ms=1,
        )
        elapsed = time.time() - t0
        record(
            "W13 SFTP 超时预算兑现",
            (not r.get("ok")) and r.get("code") == "EXEC_TIMEOUT" and elapsed < 30,
            f"code={r.get('code')} msg={r.get('message')!r} 耗时={elapsed:.2f}s",
        )

        # 预算打掉 SFTP 会话后,下一条请求必须能自己恢复。
        r = d.call(
            "fs_read_chunk",
            {"host": host_id, "path": f"{root}/big.bin", "offset": 0, "length": 64},
        )
        data = (r.get("data") or {}).get("size")
        record(
            "W14 超时后 SFTP 会话可恢复",
            r.get("ok") and isinstance(data, int) and data > 0,
            f"ok={r.get('ok')} size={data}",
        )

        # ── W15 目录树不受影响(回归) ─────────────────────────────────
        r = d.call("fs_tree", {"host": host_id, "path": root, "cap": 100})
        items = [i["relPath"] for i in ((r.get("data") or {}).get("items") or [])]
        record(
            "W15 fs_tree 回归",
            r.get("ok") and "newdir" in items,
            f"ok={r.get('ok')} items={sorted(items)}",
        )

    finally:
        try:
            proc.terminate()
            proc.wait(timeout=10)
        except Exception:
            proc.kill()
        if not args.keep:
            shutil.rmtree(home, ignore_errors=True)

    failed = [r for r in results if r[1] == FAIL]
    print("\n==== 走查汇总 ====")
    for item, verdict, evidence in results:
        print(f"{verdict}  {item}")
    print(f"\n{len(results) - len(failed)}/{len(results)} 通过")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
