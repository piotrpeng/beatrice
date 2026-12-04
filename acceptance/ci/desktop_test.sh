#!/bin/sh
# 桌面用例：开跑前清一次上次的遗留 → 跑用例 → 跑完再清一次，还清出东西就判红。
# 只跑本次改动的用例：参数给用例文件，ACC_CASE 给编号（按用例名前缀过滤）；不给参数跑全部文件。
# ACC_FILE_TIMEOUT：单个用例文件的总时限（毫秒），超了整个文件判失败、进程被杀，接着跑下一个文件。
set -u
# 先抢 Kwork-dev 的锁，免得跑到一半被别的会话重启。
[ -n "${ACC_DEV_LOCK_HELD:-}" ] || exec sh "$(dirname "$0")/dev_lock.sh" sh "$0" "$@"
cd "$(dirname "$0")/../.."
[ $# -gt 0 ] || set -- acceptance/desktop/*.test.mjs

# 退出码：0 全过、1 有红、3 环境不可用没跑。
timed() {
  _stage=$1
  shift
  if [ -z "${ACC_SELFTEST_STAGE_LOG:-}" ]; then "$@"; return; fi
  _start=$(date +%s)
  _result=0
  "$@" || _result=$?
  _row=$(printf '%s\t%s\t%s' "$_stage" "$(($(date +%s) - _start))" "$_result")
  printf '%s\n' "$_row" | tee -a "$ACC_SELFTEST_STAGE_LOG"
  return "$_result"
}
timed cleanup_before node acceptance/desktop/purge.mjs || { echo "开跑前清理失败（环境不可用？），本轮不跑" >&2; exit 3; }

if [ -n "${ACC_SELFTEST_READY_HASH:-}${ACC_SELFTEST_READY_SELECTOR:-}" ]; then
  timed route_ready node "$ACC_SELFTEST_WINDOW" "$ACC_SELFTEST_SHA" --route ||
    { echo "业务页未就绪，本轮不跑" >&2; exit 3; }
fi

timed cases node --test --test-concurrency=1 --test-timeout="${ACC_FILE_TIMEOUT:-900000}" \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="${ACC_REPORT_PATH:-report.xml}" \
  ${ACC_CASE:+--test-name-pattern="^$ACC_CASE "} \
  "$@"
rc=$?

timed cleanup_after node acceptance/desktop/purge.mjs --after || rc=1
exit $rc
