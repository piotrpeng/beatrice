#!/usr/bin/env bash
# Run the same desktop acceptance cases in a disposable Linux desktop.
set -euo pipefail
cd "$(dirname "$0")/../.."

run_in_container() {
  if [[ "$1" == --package ]]; then
    cd client
    npm_config_nodedir=/usr/local bun run install:deps
    KWORK_BUILD_FLAVOR=awb AWB_CONTROL_PLANE_URL="$ACC_CP_URL" XDT_MIGRATION_BASE_REF=HEAD \
      dbus-run-session -- xvfb-run -a bun run release:package -- --region cn --no-sign
    return
  fi
  if [[ "$1" == --prepare ]]; then
    cd client
    npm_config_nodedir=/usr/local bun run install:deps
    node scripts/ensure-deps.mjs
    # AWB 桌面冒烟在服务端跑两个引擎，只校验客户端自己的 SQLite 扩展。
    node scripts/ensure-dev-runtime-assets.mjs --sqlite-vec-only
    bun run --filter desktop build:remote-bundles
    return
  fi

  export AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL="$ACC_CP_URL"
  export AWB_ACC_NO_BACKGROUND_THROTTLE=1 XDT_DEV_SAFE_STORAGE_BASIC=1
  export ACC_APP_CHECKOUT="$PWD" ACC_CDP_URL=http://127.0.0.1:9222
  export ACC_DEV_LOCK_DIR="$HOME/kwork-dev.lock"
  # 现有用例按简体中文文案定位。Electron 在 Linux 读 GLib 的首选语言。
  export LANGUAGE=zh_CN:zh XDT_DESKTOP_LOW_MEMORY_BUILD=1
  # Vite 的 esbuild 同时扫描依赖时限制 Go 堆和线程，给 Electron 留出空间。
  export GOMEMLIMIT=384MiB GOMAXPROCS=2
  export DEBUG=vite:deps,vite:deps-scan
  export NODE_OPTIONS="--max-old-space-size=3328"

  dbus-run-session -- xvfb-run -a -s '-screen 0 1440x1000x24' bash -c '
    cd client
    bun run --filter desktop dev:remote --region=global --isolated=dev --no-sandbox
  ' > /output/desktop.log 2>&1 &
  desktop_pid=$!
  local deadline=$((SECONDS + 600))
  until node --input-type=module -e '
    const targets = await fetch(process.env.ACC_CDP_URL + "/json/list", { signal: AbortSignal.timeout(1000) })
      .then(r => r.json());
    process.exit(targets.some(t => t.type === "page" && /^http:\/\/localhost:\d+\//.test(t.url)) ? 0 : 1);
  ' >/dev/null 2>&1; do
    if ! kill -0 "$desktop_pid" 2>/dev/null || (( SECONDS >= deadline )); then
      echo 'Linux Kwork-dev 主窗口未就绪，查看 desktop.log。' >&2
      tail -n 60 /output/desktop.log >&2
      return 3
    fi
    sleep 2
  done

  if [[ "$1" == --startup ]]; then
    node --input-type=module -e '
      const { attach } = await import("./acceptance/desktop/desktop.mjs");
      const { browser, page } = await attach();
      try {
        await page.getByTestId("login-panel-awb").waitFor({ timeout: 60000 });
        await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
        await page.screenshot({ path: "/output/login.png" });
      } finally {
        await browser.close();
      }
    '
    echo 'Linux Kwork-dev 登录页已就绪。'
    return
  fi

  if [[ "$1" == --cases ]]; then
    shift
    export ACC_REPORT_PATH=/output/report.xml
    bash acceptance/ci/desktop_test.sh "$@"
    return
  fi

  # D-09 的 SSH 项目变体是现有周档。冒烟只跑 AWB 项目里的两个引擎。
  export ACC_WEEKLY=0 ACC_CASE='(D-01|D-09|D-1362)'
  export ACC_REPORT_PATH=/output/report.xml
  bash acceptance/ci/desktop_test.sh acceptance/desktop/{chat,teamshell,zz-login}.test.mjs
}

if [[ "${1:-}" == --container ]]; then
  trap '
    if [[ -n "${desktop_pid:-}" ]]; then kill "$desktop_pid" 2>/dev/null || true; fi
    if [[ -r /sys/fs/cgroup/memory.peak ]]; then cat /sys/fs/cgroup/memory.peak > /output/memory-peak-bytes; fi
    if [[ -r /sys/fs/cgroup/memory.swap.peak ]]; then cat /sys/fs/cgroup/memory.swap.peak > /output/swap-peak-bytes; fi
    if [[ -r /sys/fs/cgroup/memory.events ]]; then cat /sys/fs/cgroup/memory.events > /output/memory-events; fi
  ' EXIT
  shift
  run_in_container "$@"
  exit
fi

mode=${1:-run}
case "$mode" in
  --cases)
    shift
    (( $# > 0 )) || { echo '请指定本批桌面用例文件' >&2; exit 2; }
    for file in "$@"; do
      [[ "$file" =~ ^acceptance/desktop/[[:alnum:]_.-]+\.test\.mjs$ && -f "$file" ]] || exit 2
    done ;;
  --package|--prepare|--startup|run) ;;
  *) echo '用法：bash acceptance/ci/linux_desktop_smoke.sh [--prepare|--startup|--package]' >&2; exit 2 ;;
esac

# 独立检出可缓存 workspace 依赖。不要让 lab 部署在试跑时切换这份源码。
if [[ "$PWD" == "$(realpath -m "$HOME/kwork-lab/repo")" ]]; then
  echo '请在独立的 Linux 桌面验收检出里运行。' >&2
  exit 2
fi
if [[ "$(uname -m)" != x86_64 ]]; then
  echo 'Linux 桌面验收目前使用仓库里的 x86_64 原生模块。' >&2
  exit 2
fi

locks="$HOME/.kwork-locks"
mkdir -p "$locks"
exec 8>>"$locks/linux-desktop.lock"
if ! flock -n 8; then
  printf '等待 linux-desktop，占用者：%s\n' "$(cat "$locks/linux-desktop.owner" 2>/dev/null || echo 未登记)"
  flock -w "${ACC_LOCK_WAIT:-1800}" 8 || { echo 'Linux 桌面验收正在运行，本次没跑。' >&2; exit 75; }
fi
printf '%s\n' "${ACC_LOCK_OWNER:-Linux 桌面冒烟}" > "$locks/linux-desktop.owner"
trap 'rm -f "$locks/linux-desktop.owner"' EXIT

# 同一把桌面锁在手，先释放开发自测留用的窗口，再为本轮构建或验包腾出内存。
warm_name=kwork-selftest-$(id -u)
if docker container inspect "$warm_name" >/dev/null 2>&1; then docker rm -f "$warm_name" >/dev/null; fi

image=kwork-desktop-linux:acceptance
if [[ "$mode" == --prepare || "$mode" == --package ]]; then
  docker build --build-arg "NPM_REGISTRY=${npm_config_registry:-https://registry.npmjs.org}" \
    -t "$image" - < acceptance/ci/Dockerfile.linux-desktop
fi

cp_url=${ACC_CP_URL:-http://192.0.2.11:8787}
if [[ "$mode" == run || "$mode" == --cases ]]; then
  exec 9>>"$locks/lab.lock"
  if ! flock -n 9; then
    echo "lab 正被占用：$(cat "$locks/lab.owner" 2>/dev/null || echo 未知)" >&2
    flock -w "${ACC_LOCK_WAIT:-1800}" 9 || { echo 'lab 一直被占用，本次没跑。' >&2; exit 75; }
  fi
  client_commit=$(git rev-parse HEAD)
  lab_commit=$(git -C "$HOME/kwork-lab/repo" rev-parse HEAD 2>/dev/null || echo 未知)
  echo "客户端 $client_commit，lab $lab_commit"
  if [[ "$client_commit" != "$lab_commit" ]]; then
    echo '请先将 lab 部署到本次客户端的提交。' >&2
    exit 3
  fi
  echo "${ACC_LOCK_OWNER:-Linux 桌面冒烟}（$(date '+%m-%d %H:%M') 起）" > "$locks/lab.owner"
  trap 'rm -f "$locks/lab.owner" "$locks/linux-desktop.owner"' EXIT
elif [[ "$mode" == --startup ]]; then
  cp_url=http://127.0.0.1:1
fi

state="${ACC_LINUX_STATE_DIR:-$HOME/kwork-desktop-linux}"
reports="${ACC_LINUX_REPORT_DIR:-$state/runs}"
mkdir -p "$state/cache/electron-gyp" "$reports"
out=$(mktemp -d "$reports/$(date '+%Y%m%d-%H%M%S').XXXXXX")
echo "Linux 桌面日志和报告 $out"
args=(--rm --init --user "$(id -u):$(id -g)" --memory "${ACC_LINUX_MEMORY:-3g}"
  --memory-swap "${ACC_LINUX_MEMORY_SWAP:-5g}" --shm-size 256m
  -v "$PWD:/workspace" -v "$out:/output" -v "$state/cache:/cache"
  -v "$state/cache/electron-gyp:/tmp/.electron-gyp"
  -w /workspace -e HOME=/tmp -e XDG_CACHE_HOME=/cache -e BUN_INSTALL_CACHE_DIR=/cache/bun
  -e CI -e npm_config_registry -e npm_config_cache=/cache/npm -e ELECTRON_MIRROR
  -e "ACC_CP_URL=$cp_url" -e ACC_USER -e ACC_PASSWORD -e ACC_ADMIN_TOKEN -e ACC_TEAM_MODEL)
if [[ "$mode" != --cases ]]; then set --; fi
docker run "${args[@]}" -e ACC_CASE "$image" bash acceptance/ci/linux_desktop_smoke.sh --container "$mode" "$@"
