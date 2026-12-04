#!/usr/bin/env python3
"""Smoke：切认证模式时 codex daemon 是否跟着软重启。

**必须在执行节点容器里跑**（它要够得着运行中的 app 实例与 codex 进程）：

    docker exec kwork-node-a python3 .../smoke_codex_auth_rotation.py

要验的东西：`engine_auth_set` 曾经只 stop_all 了 cc-mgr，codex daemon 留在原地。
后果不是「少停一个进程」——codex 的 provider 锁（config.toml 的 ro-bind）与网关
proxy 地址都是 spawn 时下发的，不停就不会重下发；而同一个函数紧接着把 gateway
proxy 停掉换新的，老 daemon 指向的是已经不存在的那个 proxy，表现是切完模式后
codex 会话静默失败。

**为什么必须打到运行中的实例**：`CodexHost.stop_all()` 只认自己的内存注册表
`_procs`。在脚本里新 new 一个 CodexHost，它的注册表是空的，stop_all() 直接返回 0
——那样测出来永远是绿的，什么都证明不了（实测踩过）。所以这里走节点 ops 接口打
uvicorn 进程里的那一个，再直接数 codex 进程。

硬连接式：切之前没有存活 daemon 就以 2 退出（明说"这一轮证明不了任何事"），
不假装通过。
"""

import json
import subprocess
import sys
import urllib.request

sys.path.insert(0, "/opt/awb/server")

from awb_common.config import load_settings  # noqa: E402


def codex_pids() -> list[str]:
    out = subprocess.run(
        ["sh", "-c", "ps -eo pid,args | grep '[c]odex app-server' || true"],
        capture_output=True,
        text=True,
    ).stdout.strip()
    return [line.split()[0] for line in out.splitlines() if line.strip()]


def show(label: str) -> list[str]:
    pids = codex_pids()
    print(f"  [{label}] codex app-server pids = {pids or 'none'}")
    return pids


def main() -> int:
    settings = load_settings()
    port = int(getattr(settings, "port", 0) or 8080)
    cred = str(getattr(settings, "node_credential", "") or "")
    if not cred:
        print("SMOKE_FAIL: node_credential 未配置，够不着运行中的 ops 接口")
        return 1

    def ops(method: str, params: dict | None = None):
        body = json.dumps({"method": method, "params": params or {}}).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/internal/admin",
            data=body,
            headers={"Authorization": f"Bearer {cred}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r).get("result", {})

    before = show("before")
    if not before:
        print("SKIP-GUARD: 切之前就没有存活的 codex daemon，这一轮证明不了任何事")
        print("提示：先跑一次 smoke_awb_codex_bridge.mjs 把 daemon 拉起来")
        return 2

    try:
        print("\n=== 切到订阅模式 ===")
        ops("runtime_config_apply", {"auth_mode": "claude_subscription"})
        after = show("after-switch")
    finally:
        # 无论断言成败都复原，别把 lab 留在订阅模式（那边没配真凭证）。
        print("\n=== 切回网关模式 ===")
        ops("runtime_config_apply", {"auth_mode": "gateway"})
        show("after-revert")

    print()
    if after:
        print(f"SMOKE_FAIL: 切模式后 codex daemon 还活着 {after}")
        print("            它仍带着旧凭证与已经停掉的那个 proxy 地址")
        return 1
    print("SMOKE_OK: 切认证模式把 codex daemon 一并停掉了，下次活动会按新模式重生")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
