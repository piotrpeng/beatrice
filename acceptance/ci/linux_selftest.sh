#!/usr/bin/env bash
# 227 开发自测。参数是已推送的完整 SHA 和本任务的桌面用例。
set -euo pipefail
cd "$(dirname "$0")/../.."
sha=${1:?请提供已推送的完整提交号}
shift
[[ "$sha" =~ ^[0-9a-f]{40}$ && $# -gt 0 ]] || exit 2
check_window=false
if [[ $# == 1 && "$1" == --check-window ]]; then
  check_window=true
  shift
fi
for file in "$@"; do [[ "$file" =~ ^acceptance/desktop/[[:alnum:]_.-]+\.test\.mjs$ ]] || exit 2; done
if [[ $check_window == true && -n "${ACC_SELFTEST_READY_HASH:-}${ACC_SELFTEST_READY_SELECTOR:-}" ]]; then
  echo '--check-window 只核对窗口，请在运行用例时设置业务页预热参数。' >&2
  exit 2
fi
if [[ -n "${ACC_SELFTEST_READY_HASH:-}${ACC_SELFTEST_READY_SELECTOR:-}" ]] &&
   [[ ${ACC_SELFTEST_READY_HASH:-} != '#/'* || -z ${ACC_SELFTEST_READY_SELECTOR:-} ]]; then
  echo '请同时提供 ACC_SELFTEST_READY_HASH（以 #/ 开头）和 ACC_SELFTEST_READY_SELECTOR。' >&2
  exit 2
fi
lab=$HOME/kwork-lab/repo
state=$HOME/kwork-desktop-linux/selftest
repo=$state/repo
locks=$HOME/.kwork-locks
name=kwork-selftest-$(id -u)
mkdir -p "$locks" "$state/runs"
out=$(mktemp -d "$state/runs/${sha:0:10}.XXXXXX")
echo "证据目录 $out"
inside=/selftest/runs/$(basename "$out")
stage_log=$out/stages.tsv
printf 'stage\tseconds\texit_code\n' > "$stage_log"
stage=
restore=0
desktop_locked=0
lab_locked=0
owner=${ACC_LOCK_OWNER:-桌面开发自测}

start_stage() { stage=$1; stage_start=$SECONDS; }
end_stage() {
  local row
  printf -v row '%s\t%s\t%s' "$stage" "$((SECONDS-stage_start))" "${1:-0}"
  printf '%s\n' "$row" | tee -a "$stage_log"
  stage=
}
wait_lock() {
  local fd=$1 lock=$2 owner_file=$3 holder
  if flock -n "$fd"; then return; fi
  holder=$(cat "$owner_file" 2>/dev/null || true)
  printf '等待 %s，占用者：%s\n' "$lock" "${holder:-未登记}"
  flock -w "${ACC_LOCK_WAIT:-1800}" "$fd" || return 75
}
stop() {
  if docker container inspect "$name" >/dev/null 2>&1; then docker rm -f "$name" >/dev/null; fi
}
finish() {
  local rc=$? restore_rc=0
  trap - EXIT
  if [[ -n "$stage" ]]; then end_stage "$rc"; fi
  if (( rc && lab_locked )); then
    docker logs "$name" > "$out/client.log" 2>&1 || true
    stop
  fi
  if (( restore )); then
    start_stage restore_lab
    ACC_SELFTEST_KEEP_WINDOW=1 ACC_LOCK_HELD=1 ACC_DEPLOY_REF=main sh "$lab/acceptance/ci/lab_deploy.sh" || restore_rc=$?
    end_stage "$restore_rc"
    if (( restore_rc )); then rc=1; fi
  fi
  if (( lab_locked )); then rm -f "$locks/lab.owner"; fi
  if (( desktop_locked )); then rm -f "$locks/linux-desktop.owner"; fi
  exit "$rc"
}
trap finish EXIT
exec 8>>"$locks/linux-desktop.lock"
start_stage desktop_lock
wait_lock 8 linux-desktop "$locks/linux-desktop.owner"
desktop_locked=1
printf '%s\n' "$owner" > "$locks/linux-desktop.owner"
end_stage
exec 9>>"$locks/lab.lock"
start_stage lab_lock
wait_lock 9 lab "$locks/lab.owner"
lab_locked=1
echo "$owner $sha" > "$locks/lab.owner"
end_stage
start_stage checkout
if [[ ! -d "$repo/.git" ]]; then
  GIT_LFS_SKIP_SMUDGE=1 git clone --no-checkout --reference-if-able "$lab" "$(git -C "$lab" remote get-url origin)" "$repo"
fi
for attempt in 1 2 3; do
  if git -C "$repo" fetch -q origin "$sha"; then break; fi
  (( attempt < 3 )) || exit 3
  sleep 5
done
[[ "$(git -C "$repo" rev-parse FETCH_HEAD)" == "$sha" ]]
old=$(cat "$state/sha" 2>/dev/null || true)
warm=false
if [[ "$old" =~ ^[0-9a-f]{40}$ ]] && [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || true)" == true ]] &&
   git -C "$repo" diff --quiet "$old" "$sha" -- . ':(exclude)client/apps/desktop/src/renderer/**'; then
  warm=true
fi
if [[ $warm == false ]]; then stop; fi
GIT_LFS_SKIP_SMUDGE=1 git -C "$repo" checkout -q --detach "$sha"
git -C "$repo" diff --quiet HEAD
[[ "$(git -C "$repo" rev-parse HEAD)" == "$sha" ]]
for file in "$@"; do [[ -f "$repo/$file" ]] || exit 2; done
if [[ -n "${ACC_SELFTEST_READY_HASH:-}" ]] && ! grep -q 'ACC_SELFTEST_READY_HASH' "$repo/acceptance/ci/desktop_test.sh"; then
  echo '目标提交的桌面用例入口尚不支持业务页预热。' >&2
  exit 2
fi
printf '%s\n' "$sha" > "$state/sha.new"
mv "$state/sha.new" "$state/sha"
end_stage
start_stage deploy_lab
if [[ "$(git -C "$lab" rev-parse HEAD)" != "$sha" ]]; then
  restore=1
  ACC_SELFTEST_KEEP_WINDOW=1 ACC_LOCK_HELD=1 ACC_DEPLOY_REF="$sha" sh "$lab/acceptance/ci/lab_deploy.sh"
fi
[[ "$(git -C "$lab" rev-parse HEAD)" == "$sha" ]]
end_stage
image=kwork-desktop-linux:acceptance
start() {
  local cache=$HOME/kwork-desktop-linux/cache
  mkdir -p "$cache/electron-gyp"
  docker build -q -t "$image" --build-arg "NPM_REGISTRY=${npm_config_registry:-http://192.0.2.10:4873}" - < "$repo/acceptance/ci/Dockerfile.linux-desktop"
  docker run -d --init --name "$name" --user "$(id -u):$(id -g)" \
    -v "$PWD/acceptance/ci/linux_selftest_window.mjs:/opt/selftest-window.mjs:ro" \
    -v "$repo:/workspace" -v "$state:/selftest" -v "$cache:/cache" -v "$cache/electron-gyp:/tmp/.electron-gyp" -w /workspace \
    -e HOME=/tmp -e XDG_CACHE_HOME=/cache -e BUN_INSTALL_CACHE_DIR=/cache/bun \
    -e npm_config_registry="${npm_config_registry:-http://192.0.2.10:4873}" -e ELECTRON_MIRROR -e CI=1 \
    -e KWORK_SELFTEST_SHA_FILE=/selftest/sha -e ACC_APP_CHECKOUT=/workspace -e ACC_DEV_LOCK_DIR=/tmp/selftest.lock \
    -e ACC_CDP_URL=http://127.0.0.1:9222 -e ACC_CP_URL=http://192.0.2.11:8787 -e AWB_PRODUCT_MODE=1 \
    -e AWB_CONTROL_PLANE_URL=http://192.0.2.11:8787 -e LANGUAGE=zh_CN:zh -e XDT_DEV_SAFE_STORAGE_BASIC=1 \
    -e AWB_ACC_NO_BACKGROUND_THROTTLE=1 "$image" bash -ec '
      cd client
      npm_config_nodedir=/usr/local bun run install:deps
      node scripts/ensure-deps.mjs
      node scripts/ensure-dev-runtime-assets.mjs --sqlite-vec-only
      # Forge 从 app 的 node_modules 搜索 Electron，无法通过 bun.lock 定位 hoist 根。
      if [[ ! -e apps/desktop/node_modules/electron ]]; then
        mkdir -p apps/desktop/node_modules
        ln -s ../../../node_modules/electron apps/desktop/node_modules/electron
      fi
      exec dbus-run-session -- xvfb-run -a -s "-screen 0 1440x1000x24" bun run --filter desktop dev:remote --region=global --isolated=dev --no-sandbox --disable-dev-shm-usage
    '
}
probe() { docker exec "$name" node /opt/selftest-window.mjs "$sha" "$@"; }
start_stage window_ready
began=$SECONDS
if [[ $warm == false ]] || ! probe --refresh > "$out/window-reuse.log" 2>&1; then
  stop
  start
  until probe > "$out/window.log" 2>&1; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" == true && $((SECONDS-began)) -lt 900 ]] || exit 3
    sleep 3
  done
  warm=false
fi
printf 'sha=%s warm=%s ready_seconds=%s\n' "$sha" "$warm" "$((SECONDS-began))" | tee "$out/version.txt"
end_stage
if [[ $check_window == false ]]; then
  start_stage desktop_test
  docker exec -e ACC_SELFTEST_READY_HASH -e ACC_SELFTEST_READY_SELECTOR -e ACC_SELFTEST_STAGE_LOG="$inside/stages.tsv" \
    -e ACC_SELFTEST_WINDOW=/opt/selftest-window.mjs -e ACC_SELFTEST_SHA="$sha" -e ACC_CASE -e ACC_WEEKLY -e ACC_USER -e ACC_PASSWORD -e ACC_ADMIN_TOKEN -e ACC_TEAM_MODEL -e ACC_REPORT_PATH="$inside/report.xml" \
    "$name" bash acceptance/ci/desktop_test.sh "$@"
  end_stage
fi
probe "$inside/ready.png"
docker stats --no-stream --format '{{.MemUsage}}' "$name" | tee "$out/idle-memory.txt"
# 计时器只回收本轮的实例；锁内检查防止误杀已接手的任务。
ln -sfn "$out" "$state/latest"
( exec 8>&- 9>&-; sleep 300
  flock "$locks/linux-desktop.lock" bash -c '
    if [[ "$(readlink "$1/latest")" == "$2" ]]; then docker rm -f "$3" >/dev/null 2>&1 || true; fi
  ' _ "$state" "$out" "$name"
) </dev/null >/dev/null 2>&1 &
