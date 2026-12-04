#!/bin/sh
# 验收轮的桌面部分，在用户本机 Git Bash 里跑：把本机检出更新到最新的 main，按标准命令重启 Kwork-dev，
# 再只跑上一轮验过之后新增 / 改动的桌面用例文件（周档用例不跑）。用例跑完了（有红也算）就记下这一轮验到的提交。lab 要先由 lab_deploy.sh --changed 重建到同一个提交。
# 检出不在 main 或有未提交改动时直接失败，不动用户的东西。
set -eu
APP="${ACC_APP_CHECKOUT:-/d/Document/项目管理系统/kwork}"
# 下面的 merge 会改到正在执行的这份脚本；先换成临时副本再跑。
if [ -z "${ACC_ROUND_COPY:-}" ]; then
  tmp=$(mktemp)
  cp "$0" "$tmp"
  ACC_ROUND_COPY="$tmp" exec sh "$tmp" "$@"
fi
# 整段持有 Kwork-dev 的锁：重启和跑用例之间不让别人插进来重启。
# 锁被占超过 3 小时视为残留（忘关的前台 dev、卡死的命令），直接强制收回，不干等。
[ -n "${ACC_DEV_LOCK_HELD:-}" ] || ACC_LOCK_PREEMPT_AFTER="${ACC_LOCK_PREEMPT_AFTER:-10800}" ACC_LOCK_OWNER="${ACC_LOCK_OWNER:-验收轮}" exec sh "$APP/acceptance/ci/dev_lock.sh" sh "$0" "$@"
trap 'rm -f "$ACC_ROUND_COPY"' EXIT
state="${ACC_ROUND_STATE:-/c/Temp/kwork-desktop-round.green}"
cd "$APP"

branch=$(git rev-parse --abbrev-ref HEAD)
if [ "$branch" != "main" ]; then
  echo "本机检出当前在分支 $branch，没跑。" >&2
  exit 1
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "本机检出有未提交改动，没跑：" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi
git fetch -q origin main
git merge --ff-only -q FETCH_HEAD
sha=$(git rev-parse HEAD)
if [ -z "${ACC_ROUND_STATE:-}" ]; then
  state="$(git rev-parse --git-common-dir)/kwork-acceptance-round.last"
fi
base=$(cat "$state" 2>/dev/null || true)
[ -n "$base" ] || { echo "没有上一轮验过的记录（$state），算不出本轮范围" >&2; exit 1; }
echo "本轮范围 $(git rev-parse --short "$base")..$(git rev-parse --short "$sha")"

(cd client && AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL="${ACC_CP_URL:-http://192.0.2.11:8787}" AWB_ACC_NO_BACKGROUND_THROTTLE=1 \
  bun run restart:desktop:remote --region=global --isolated=dev)

files=$(git diff --name-only --diff-filter=AM "$base" "$sha" -- 'acceptance/desktop/*.test.mjs')
if [ -z "$files" ]; then
  echo "本轮没有新增 / 改动的桌面用例"
  echo "$sha" >"$state"
  exit 0
fi
echo "本轮跑这些桌面用例文件：" $files
rc=0
# shellcheck disable=SC2086 —— 文件名不含空格
bash acceptance/ci/desktop_test.sh $files || rc=$?
case "$rc" in 0 | 1) echo "$sha" >"$state" ;; esac
exit "$rc"
