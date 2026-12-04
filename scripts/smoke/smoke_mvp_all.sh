#!/usr/bin/env bash
# One-shot MVP automated acceptance (no Electron UI).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

echo "==> database DDL and 1.1.0 migration gate"
bash scripts/smoke/ddl_gate.sh

echo "==> server smoke_fs"
python server/tests/smoke_fs.py

echo "==> product mode C1/C2/C7"
node scripts/smoke/smoke_awb_product_mode.mjs

echo "==> phase5 hardening"
python scripts/smoke/smoke_awb_hardening.py

echo "==> admin api"
python scripts/smoke/smoke_admin_api.py

BRIDGES_EXERCISED=1

echo "==> ccmgr bridge"
if [ -n "${AWB_SMOKE_SERVER_URL:-}" ] && [ -n "${AWB_SMOKE_TOKEN:-}" ]; then
  node scripts/smoke/smoke_awb_ccmgr_bridge.mjs "$AWB_SMOKE_SERVER_URL" "$AWB_SMOKE_TOKEN"
else
  echo "!! NOT EXERCISED: ccmgr bridge needs AWB_SMOKE_SERVER_URL + AWB_SMOKE_TOKEN"
  BRIDGES_EXERCISED=0
fi

echo "==> codex bridge"
if [ -n "${AWB_SMOKE_SERVER_URL:-}" ] && [ -n "${AWB_SMOKE_TOKEN:-}" ]; then
  node scripts/smoke/smoke_awb_codex_bridge.mjs "$AWB_SMOKE_SERVER_URL" "$AWB_SMOKE_TOKEN"
else
  echo "!! NOT EXERCISED: codex bridge needs AWB_SMOKE_SERVER_URL + AWB_SMOKE_TOKEN"
  BRIDGES_EXERCISED=0
fi

if [ "$BRIDGES_EXERCISED" != "1" ]; then
  echo "!! 桥接 smoke 未全部跑到，不打印 SMOKE_MVP_ALL_OK（设置 AWB_SMOKE_SERVER_URL + AWB_SMOKE_TOKEN 后重跑）"
  exit 1
fi

echo "SMOKE_MVP_ALL_OK"
