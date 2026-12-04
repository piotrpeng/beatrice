#!/bin/sh
# 把测试机上的 lab 切到最新的 Kwork 并重建，整段持有 lab 锁。
#   lab_deploy.sh                       只重建
#   lab_deploy.sh <pytest 参数…>         重建后在同一份检出里跑 acceptance/lab 的这些用例（会话收尾、每晚定时都走这里）
# 例：ACC_LOCK_OWNER="<会话标题>" sh ~/kwork-lab/repo/acceptance/ci/lab_deploy.sh test_fs.py test_admin.py::test_x
# ACC_DEPLOY_REF=<分支>：部署这个远端分支（默认 Kwork）；验完再不带它跑一次切回 Kwork。
# ACC_SUITE=<档名>（每晚 / 每周定时用）：这个提交在本档已经测绿就直接通过；测红时列出上次测绿之后进来的提交。
#   ACC_SUITE=round lab_deploy.sh --changed   只跑上一轮验过之后新增 / 改动的 lab 用例文件（验收轮用）。
#   用例跑完了（有红也算）就记下这一轮验到的提交，下一轮从这里往后算，红的用例由汇报交给用户、由每晚快档继续盯着。
set -eu
# 重建会把 lab 检出切到别的提交，连带改掉正在执行的这份脚本；先换成临时副本再跑。
if [ -z "${ACC_DEPLOY_COPY:-}" ]; then
  tmp=$(mktemp)
  cp "$0" "$tmp"
  ACC_DEPLOY_COPY="$tmp" exec sh "$tmp" "$@"
fi
trap 'rm -f "$ACC_DEPLOY_COPY"' EXIT
# 用例要的凭据（LDAP 绑定密码这类）放测试机的 ~/.config/kwork-acc.env（600），不进仓库
if [ -f "$HOME/.config/kwork-acc.env" ]; then set -a; . "$HOME/.config/kwork-acc.env"; set +a; fi

locks="$HOME/.kwork-locks"
mkdir -p "$locks"
if [ "${ACC_LOCK_HELD:-}" != 1 ]; then
  exec 9>>"$locks/lab.lock"
  if ! flock -n 9; then
    echo "lab 正被占用：$(cat "$locks/lab.owner" 2>/dev/null || echo 未知)；排队等待，最多 ${ACC_LOCK_WAIT:-1800} 秒" >&2
    flock -w "${ACC_LOCK_WAIT:-1800}" 9 || { echo "lab 一直被占用，本次没跑" >&2; exit 75; }
  fi
fi
# 部署期间持有 lab 锁，开发自测若在运行也持有这把锁。
if [ "${ACC_SELFTEST_KEEP_WINDOW:-}" != 1 ]; then
  warm_name=kwork-selftest-$(id -u)
  if docker container inspect "$warm_name" >/dev/null 2>&1; then docker rm -f "$warm_name" >/dev/null; fi
fi
suite="${ACC_SUITE:-}"
echo "${ACC_LOCK_OWNER:-${CI_JOB_URL:-手动部署}}（$(date '+%m-%d %H:%M') 起，重建 lab${1:+ 并跑用例}）" >"$locks/lab.owner"
cd "$HOME/kwork-lab/repo"

# 锁在手里就没人在用 lab：停在别的分支只是没切回来的残留，直接切走；有未提交改动才可能是有人在手改，不替人丢。
if ! git diff --quiet HEAD; then
  echo "lab 检出有未提交改动，没部署：" >&2
  git status --short >&2
  exit 1
fi
# 测试机连 GitLab 偶尔认证失败（HTTP Basic: Access denied），隔几秒重试就好。
n=0
until git fetch -q origin "${ACC_DEPLOY_REF:-main}"; do
  n=$((n + 1))
  [ "$n" -ge 3 ] && { echo "连续 3 次 git fetch 失败，没部署" >&2; exit 1; }
  sleep 10
done
sha=$(git rev-parse FETCH_HEAD)
if [ -n "$suite" ] && [ "$(cat "$locks/lab.$suite.green" 2>/dev/null)" = "$sha" ]; then
  echo "$(git rev-parse --short "$sha") 的 $suite 档已经测绿，本次直接通过"
  exit 0
fi
git checkout -q --detach "$sha"

# team 分支会把 CP schema 升到更高版本，Kwork 的 CP 遇到未来版本拒绝启动。team 多出的只是新表和带默认值的列，
# 旧代码不碰它们，把版本号退回 Kwork 的即可；本来就是 Kwork 时这条什么都不改。
want=$(grep -m1 '^SCHEMA_VERSION' server/control-plane/awb_cp/control_store.py | tr -dc 0-9)
docker exec -i -e AWB_LAB_SCHEMA_WANT="$want" kwork-control-plane python - 2>/dev/null <<'PYTHON' || true
import os

import pymysql

env = os.environ
with pymysql.connect(host=env['AWB_MYSQL_HOST'], port=int(env['AWB_MYSQL_PORT']),
                     user=env['AWB_MYSQL_USER'], password=env['AWB_MYSQL_PASSWORD'],
                     database=env['AWB_MYSQL_DATABASE'], ssl_ca=env.get('AWB_MYSQL_SSL_CA'),
                     connect_timeout=5, autocommit=True) as connection, connection.cursor() as cursor:
    cursor.execute("UPDATE schema_meta SET version=%s WHERE component='control-plane' AND version>%s",
                   (int(env['AWB_LAB_SCHEMA_WANT']),) * 2)
PYTHON

compose="docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab"
# 加假模型之前的分支没有 fake-model 服务（部署旧分支时也要能用）。
fake=$($compose config --services | grep -x fake-model || true)
$compose up --build -d $fake control-plane execution-node-a execution-node-b node-upgrade-target node-upgrader
# 假模型的脚本是挂进去的，容器配置没变时 up 不会重启它；每次部署都重启一下，拿到这个提交的脚本。
[ -z "$fake" ] || $compose restart fake-model

for port in 8787 8789 8790; do
  i=0
  until curl -fsS -m 3 "http://127.0.0.1:$port/ready" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -ge 90 ] && { echo "端口 $port 等 180 秒仍未就绪" >&2; exit 1; }
    sleep 2
  done
done
# 管理端的网关地址、Codex 认证模式存在库里，换代码不会跟着变：这个提交的 lab 有假模型，就把网关指向它
# （它把没带 ACC-FAKE 的请求原样转给真网关），Codex 也走网关（订阅模式直连 ChatGPT，不经假模型；
# 用例开跑时再切会和 Codex 守护进程的异步重启撞车）。没有假模型（部署的是加它之前的分支）就把网关指回真网关。
# 对外访问地址也存在库里，钉成 compose 给控制面的那个，渠道绑定链接、分享链接才指向 lab 而不是同机生产。
public="\"public_base_url\":\"http://$(sed -n 's/^AWB_LAB_HOST=//p' deploy/docker/.env.lab):8787\""
if [ -n "$fake" ]; then
  settings="{$public,\"gateway_base_url\":\"http://fake-model:3000\",\"codex_auth_mode\":\"gateway\"}"
else
  settings="{$public,\"gateway_base_url\":\"$(sed -n 's/^ANTHROPIC_BASE_URL=//p' deploy/docker/.env.lab)\"}"
fi
admin_token=$(sed -n 's/^AWB_ADMIN_TOKEN=//p' deploy/docker/.env.lab)
curl -fsS -m 30 -o /dev/null -X POST http://127.0.0.1:8787/rpc -H "Authorization: Bearer ${admin_token:-admin-docker-token}" \
  -H 'Content-Type: application/json' -d "{\"method\":\"admin_platform_settings_set\",\"params\":$settings}" \
  || { echo "设网关 / Codex 认证模式失败：$settings" >&2; exit 1; }
# 等配置下发、Codex 守护进程按新模式重启完，再让用例开跑
sleep 20
echo "lab 已部署到 $(git rev-parse --short HEAD)，$settings"
if [ "${1:-}" = --changed ]; then
  shift
  base=$(cat "$locks/lab.$suite.green" 2>/dev/null || true)
  [ -n "$base" ] || { echo "没有 ${suite:-（未设 ACC_SUITE）} 档上一轮验过的记录，算不出本轮范围" >&2; exit 1; }
  echo "本轮范围 $(git rev-parse --short "$base")..$(git rev-parse --short "$sha")："
  git log --oneline --no-merges "$base..$sha"
  files=$(git diff --name-only --diff-filter=AM "$base" "$sha" -- 'acceptance/lab/test_*.py' | sed 's#^acceptance/lab/##')
  if [ -z "$files" ]; then
    echo "本轮没有新增 / 改动的 lab 用例"
    echo "$sha" >"$locks/lab.$suite.green"
    exit 0
  fi
  echo "本轮跑这些 lab 用例文件：" $files
  # shellcheck disable=SC2086 —— 文件名不含空格，按词拆开传给 pytest
  set -- $files -m "not weekly" "$@"
  rc=0
  (cd acceptance/lab && ACC_LOCK_HELD=1 ACC_SWEEP="${ACC_SWEEP:-1}" \
    timeout -s INT -k 3m "${ACC_RUN_TIMEOUT:-60m}" ~/acc-venv/bin/python -m pytest -p no:cacheprovider "$@") || rc=$?
  # pytest 0 = 全过、1 = 有红：用例都跑到了，这一轮算验过。其余（环境不可用、收集出错、超时）下一轮照样从上次往后算。
  case "$rc" in 0 | 1) echo "$sha" >"$locks/lab.$suite.green" ;; esac
  exit "$rc"
fi
[ $# -eq 0 ] && exit 0

rc=0
(cd acceptance/lab && ACC_LOCK_HELD=1 ACC_SWEEP="${ACC_SWEEP:-1}" \
  timeout -s INT -k 3m "${ACC_RUN_TIMEOUT:-60m}" ~/acc-venv/bin/python -m pytest -p no:cacheprovider "$@") || rc=$?
[ -z "$suite" ] && exit "$rc"
if [ "$rc" = 0 ]; then
  echo "$sha" >"$locks/lab.$suite.green"
else
  green=$(cat "$locks/lab.$suite.green" 2>/dev/null || true)
  if [ -n "$green" ] && git merge-base --is-ancestor "$green" "$sha" 2>/dev/null; then
    echo "$suite 档上次测绿在 $(git rev-parse --short "$green")，之后进来的提交：" >&2
    git log --oneline --no-merges "$green..$sha" >&2
  fi
fi
exit "$rc"
