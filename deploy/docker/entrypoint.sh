#!/usr/bin/env bash
set -euo pipefail

export AWB_ROLE="${AWB_ROLE:?AWB_ROLE must be control-plane, execution-node or node-upgrader}"

# Node 升级执行器：复用 CP 镜像，不连数据库，只和 CP 通信、跑 Ansible。
if [[ "$AWB_ROLE" == "node-upgrader" ]]; then
  exec python -m awb_cp.node_upgrader
fi
export AWB_DATA_DIR="${AWB_DATA_DIR:-/data}"
export AWB_MYSQL_HOST="${AWB_MYSQL_HOST:-mysql}"
export AWB_MYSQL_PORT="${AWB_MYSQL_PORT:-3306}"
export AWB_MYSQL_USER="${AWB_MYSQL_USER:-awb}"
export AWB_MYSQL_PASSWORD="${AWB_MYSQL_PASSWORD:-awbpass}"
export AWB_MYSQL_DATABASE="${AWB_MYSQL_DATABASE:?AWB_MYSQL_DATABASE is required}"
# 三个角色包各在一个目录下：shared 两边都要，另外两个各自只有本角色的镜像里有。
export PYTHONPATH="/opt/awb/server/shared:/opt/awb/server/control-plane:/opt/awb/server/execution-node:${PYTHONPATH:-}"

case "$AWB_ROLE" in
  control-plane)
    AWB_ENTRY_MODULE=awb_cp
    mkdir -p "$AWB_DATA_DIR/signing"
    chown -R awb:awb "$AWB_DATA_DIR"
    chmod 0750 "$AWB_DATA_DIR/signing"
    ;;
  execution-node)
    AWB_ENTRY_MODULE=awb_node
    export AWB_NODE_ID="${AWB_NODE_ID:?AWB_NODE_ID is required}"
    export AWB_NODE_NAME="${AWB_NODE_NAME:-$AWB_NODE_ID}"
    export AWB_NODE_PUBLIC_URL="${AWB_NODE_PUBLIC_URL:?AWB_NODE_PUBLIC_URL is required}"
    export AWB_CONTROL_PLANE_URL="${AWB_CONTROL_PLANE_URL:?AWB_CONTROL_PLANE_URL is required}"
    # 凭证不再必填：节点首次启动时自己生成一枚写到 $AWB_DATA_DIR/node-credential，
    # 之后一直用它。管理端「资源 → 待审批」批准这台节点即完成接入。设了
    # AWB_NODE_CREDENTIAL 就用设的那个（老部署照旧可用）。
    export AWB_TOKEN_SIGNING_PUBLIC_KEY="${AWB_TOKEN_SIGNING_PUBLIC_KEY:-/keys/node-token.pub}"
    claude_bin="${AWB_CLAUDE_BIN:-claude}"
    # 默认值与 awb_node/session/codex_host.py 的 _DEFAULT_CODEX_BIN 一致（跨组契约
    # §1 定死的托管安装路径，不在 PATH 上）。
    codex_bin="${AWB_CODEX_BIN:-/opt/awb/codex/packages/standalone/current/codex}"
    export AWB_CC_MGR_BUNDLE="${AWB_CC_MGR_BUNDLE:-/opt/awb/cc-mgr/cc-mgr.mjs}"
    export AWB_CC_MGR_ENABLED="${AWB_CC_MGR_ENABLED:-true}"
    export AWB_ISOLATION_SANDBOX="bwrap"
    export AWB_ISOLATION_USER_PREFIX="${AWB_ISOLATION_USER_PREFIX:-awb_}"
    mkdir -p "$AWB_DATA_DIR/operators" "$AWB_DATA_DIR/ccmgr" "$AWB_DATA_DIR/ccmgr-logs" "$AWB_DATA_DIR/tmp"
    chmod 0711 "$AWB_DATA_DIR" "$AWB_DATA_DIR/operators"
    chmod 0700 "$AWB_DATA_DIR/ccmgr" "$AWB_DATA_DIR/ccmgr-logs" "$AWB_DATA_DIR/tmp"
    if ! command -v bwrap >/dev/null 2>&1; then
      echo "[entrypoint] execution-node requires bwrap" >&2
      exit 1
    fi
    if ! command -v "$claude_bin" >/dev/null 2>&1; then
      echo "[entrypoint] Claude binary not found: $claude_bin" >&2
      exit 1
    fi
    "$claude_bin" --version
    # 两个引擎一视同仁：codex 二进制坏了也必须在启动时就退出，而不是等用户开会话
    # 才拿到一个 codex_disabled。构建期 Dockerfile 已经 pin + 自检过一次，运行期这
    # 一次挡的是「镜像换了 / 挂载覆盖了 / AWB_CODEX_BIN 指错了」。
    # 托管安装路径是绝对路径、不在 PATH 上，所以绝对路径走可执行位判断，裸命令名
    # 才走 PATH 查找 —— 与 codex_host.codex_binary_present 同一口径。
    case "$codex_bin" in
      /*)
        if [[ ! -x "$codex_bin" ]]; then
          echo "[entrypoint] codex binary not executable: $codex_bin" >&2
          exit 1
        fi
        ;;
      *)
        if ! command -v "$codex_bin" >/dev/null 2>&1; then
          echo "[entrypoint] codex binary not found on PATH: $codex_bin" >&2
          exit 1
        fi
        ;;
    esac
    "$codex_bin" --version
    ;;
  *)
    echo "[entrypoint] invalid AWB_ROLE: $AWB_ROLE" >&2
    exit 1
    ;;
esac

for i in $(seq 1 60); do
  if python - <<'PY'
import os
import pymysql

from awb_common.db import MysqlConfig

config = MysqlConfig.from_parts(
    host=os.environ["AWB_MYSQL_HOST"],
    port=int(os.environ["AWB_MYSQL_PORT"]),
    user=os.environ["AWB_MYSQL_USER"],
    password=os.environ["AWB_MYSQL_PASSWORD"],
    database=os.environ["AWB_MYSQL_DATABASE"],
    ssl_ca=os.environ.get("AWB_MYSQL_SSL_CA"),
    ssl_cert=os.environ.get("AWB_MYSQL_SSL_CERT"),
    ssl_key=os.environ.get("AWB_MYSQL_SSL_KEY"),
    ssl_verify_identity=os.environ.get("AWB_MYSQL_SSL_VERIFY_IDENTITY", "false").lower()
    in {"1", "true", "yes", "on"},
)
conn = pymysql.connect(**config.connect_kwargs())
conn.close()
PY
  then
    break
  fi
  if [[ "$i" == "60" ]]; then
    echo "[entrypoint] MySQL unavailable" >&2
    exit 1
  fi
  sleep 2
done

exec python -m "$AWB_ENTRY_MODULE" \
  --host 0.0.0.0 \
  --port "${AWB_PORT:-8788}" \
  --data-dir "$AWB_DATA_DIR" \
  --admin-token "${AWB_ADMIN_TOKEN:-}"
