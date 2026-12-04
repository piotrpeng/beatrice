#!/bin/bash
# DDL 一致性与升级闸门：
# 1. 从冻结的 1.1.0 schema 起步，真 MySQL 验证 CP v5 / Node v3 升到当前版本不丢数据；
# 2. 用当前代码在空库上建一次表，mysqldump --no-data，与
#    scripts/smoke/ddl-baseline/baseline-schema-{node,control}.sql 逐行 diff。
#
#   scripts/smoke/ddl_gate.sh node
#   scripts/smoke/ddl_gate.sh control
#   scripts/smoke/ddl_gate.sh            # 两个都跑
#
# 需要一个能连的 MySQL 8。默认 127.0.0.1:3306 / awb / awbpass，可用
# AWB_MYSQL_HOST / _PORT / _USER / _PASSWORD 覆盖。迁移测试建随机临时库，
# 管理账号默认 root / awbroot，可用 MYSQL_ROOT_USER / MYSQL_ROOT_PASSWORD 覆盖。
# mysqldump 路径用 MYSQLDUMP 覆盖，默认走 PATH。
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MYSQLDUMP="${MYSQLDUMP:-mysqldump}"
PYTHON="${PYTHON:-python}"
export AWB_MYSQL_HOST="${AWB_MYSQL_HOST:-127.0.0.1}"
export AWB_MYSQL_PORT="${AWB_MYSQL_PORT:-3306}"
export AWB_MYSQL_USER="${AWB_MYSQL_USER:-awb}"
export AWB_MYSQL_PASSWORD="${AWB_MYSQL_PASSWORD:-awbpass}"
export MYSQL_ROOT_USER="${MYSQL_ROOT_USER:-root}"
export MYSQL_ROOT_PASSWORD="${MYSQL_ROOT_PASSWORD:-awbroot}"
export AWB_DDLGATE_REPO="$REPO"

require_mysql() {
  "$PYTHON" - <<'PY'
import os
import socket
import sys

host = os.environ["AWB_MYSQL_HOST"]
port = int(os.environ["AWB_MYSQL_PORT"])
try:
    with socket.create_connection((host, port), timeout=3):
        pass
except OSError as exc:
    print(f"DDL gate FAILED: MySQL is required at {host}:{port}: {exc}", file=sys.stderr)
    raise SystemExit(1)
PY
}

run_migration_gate() {
  local role="$1"
  local test_name
  case "$role" in
    control) test_name="test_control_v5_to_current_preserves_existing_data" ;;
    node) test_name="test_node_v3_to_v6_preserves_existing_data" ;;
    *) echo "DDL gate FAILED: unknown role: $role" >&2; return 1 ;;
  esac
  "$PYTHON" -m pytest -q -p no:cacheprovider \
    "$REPO/server/tests/test_mysql_1_1_to_1_2_migration.py::test_frozen_1_1_0_schema_fixtures_match_release_commit" \
    "$REPO/server/tests/test_mysql_1_1_to_1_2_migration.py::$test_name"
}

gate_one() {
  local role="$1"
  local db="ddlgate_$role"
  local baseline="$REPO/scripts/smoke/ddl-baseline/baseline-schema-$role.sql"
  local actual
  actual="$(mktemp)"

  AWB_DDLGATE_DB="$db" "$PYTHON" - "$role" <<'PY' || return 1
import os, sys, tempfile
repo = os.environ["AWB_DDLGATE_REPO"]
sys.path[:0] = [
    os.path.join(repo, "server", d)
    for d in ("shared", "control-plane", "execution-node")
]
import pymysql
db = os.environ["AWB_DDLGATE_DB"]
conn = dict(
    host=os.environ["AWB_MYSQL_HOST"], port=int(os.environ["AWB_MYSQL_PORT"]),
    user=os.environ["MYSQL_ROOT_USER"], password=os.environ["MYSQL_ROOT_PASSWORD"],
)
c = pymysql.connect(**conn); cur = c.cursor()
cur.execute(f"DROP DATABASE IF EXISTS `{db}`")
cur.execute(f"CREATE DATABASE `{db}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci")
c.commit(); c.close()

from awb_common.db import MysqlConfig
cfg = MysqlConfig.from_parts(database=db, **conn)
if sys.argv[1] == "node":
    from awb_common.store.base import Store
    Store(cfg, tempfile.mkdtemp(prefix="ddlgate-"))
else:
    from awb_cp.control_store import ControlStore
    ControlStore(cfg)
PY

  "$MYSQLDUMP" -h"$AWB_MYSQL_HOST" -P"$AWB_MYSQL_PORT" -u"$MYSQL_ROOT_USER" \
    -p"$MYSQL_ROOT_PASSWORD" --no-data --skip-dump-date --skip-add-drop-table \
    --compact --skip-comments "$db" 2>/dev/null > "$actual"

  # MySQL 8 与 MariaDB 客户端只在兼容指令版本和 sandbox banner 上有输出差异；
  # baseline 守的是业务 DDL，不让客户端品牌差异制造假红。
  "$PYTHON" - "$actual" <<'PY'
from pathlib import Path
import re
import sys

path = Path(sys.argv[1])
raw = [
    line.replace("/*!40101 SET character_set_client = utf8mb4 */;", "/*!50503 SET character_set_client = utf8mb4 */;")
    for line in path.read_text(encoding="utf-8").splitlines()
    if not line.startswith("/*M!999999\\- enable the sandbox mode */")
]
lines = []
index_lines = []
def flush_indexes(next_line: str | None) -> None:
    if not index_lines:
        return
    ordered = sorted(
        index_lines,
        key=lambda item: re.match(r"  (?:UNIQUE )?KEY `([^`]+)`", item).group(1),
    )
    for offset, item in enumerate(ordered):
        comma = "," if offset < len(ordered) - 1 or next_line is not None and not next_line.startswith(") ENGINE") else ""
        lines.append(item.rstrip(",") + comma)
    index_lines.clear()

for line in raw:
    if line.startswith("  KEY ") or line.startswith("  UNIQUE KEY "):
        index_lines.append(line)
        continue
    flush_indexes(line)
    lines.append(line)
flush_indexes(None)
path.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY

  if [[ "${UPDATE_BASELINES:-0}" == "1" ]]; then
    cp "$actual" "$baseline"
    echo "DDL baseline updated: $role"
    rm -f "$actual"
    return 0
  fi

  if diff -u "$baseline" "$actual"; then
    echo "DDL gate OK: $role"
    rm -f "$actual"
    return 0
  fi
  echo "DDL gate FAILED: $role (actual dump kept at $actual)"
  return 1
}

rc=0
require_mysql || exit 1
for role in ${1:-node control}; do
  if ! run_migration_gate "$role"; then
    rc=1
    continue
  fi
  gate_one "$role" || rc=1
done
exit $rc
