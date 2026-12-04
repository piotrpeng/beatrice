#!/usr/bin/env python3
"""Phase 5 smoke: operator RPC + 本机凭证走节点管理入口.

Prints SMOKE_AWB_HARDENING_OK
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[2] / "server"
for _p in (_SERVER / "shared", _SERVER / "control-plane", _SERVER / "execution-node", _SERVER / "tests"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

from awb_common.cli import create_app
from test_mysql_util import settings_and_signer_for_test


def main() -> int:
    try:
        from fastapi.testclient import TestClient
    except ImportError:
        print("fastapi required", file=sys.stderr)
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="awb-hard-"))
    try:
        settings, signer = settings_and_signer_for_test(tmp, admin_token="admin-hard-token")
        app = create_app(settings)
        app.state.projections.upsert(
            {"user_id": "alice", "username": "alice", "display_name": "Alice", "kind": "human", "assignment_revision": 1, "session_epoch": 1}
        )
        tok, _ = signer.issue_access_token(
            user_id="alice", node_id="node-test", assignment_revision=1, ttl_seconds=300
        )

        with TestClient(app) as client:
            # normal rpc
            for _ in range(3):
                r = client.post(
                    "/rpc",
                    headers={"Authorization": f"Bearer {tok}"},
                    json={"method": "whoami", "params": {}},
                )
                assert r.status_code == 200, r.text

            # 本机凭证当管理票（节点容器里的脚本就这么调）
            r = client.post(
                "/internal/admin",
                headers={"Authorization": f"Bearer {settings.node_credential}"},
                json={"method": "node_status", "params": {}},
            )
            assert r.status_code == 200, r.text

        print("SMOKE_AWB_HARDENING_OK")
        return 0
    except Exception as e:
        print(f"SMOKE_AWB_HARDENING_FAIL: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
