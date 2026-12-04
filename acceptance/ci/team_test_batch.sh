#!/usr/bin/env bash
# 仅部署本次选定且已进入 main 的提交。就绪清单供版本核验员工回读。
set -euo pipefail
[[ ${TEAM_BATCH_SHA:?} =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$TEAM_BATCH_SHA" "$CI_COMMIT_SHA"
case "${TEAM_BATCH_CLIENT:?expected linux, linux-package or none}" in linux|linux-package|none) ;; *) exit 2 ;; esac
git checkout -q --detach "$TEAM_BATCH_SHA"
mkdir -p team-batch
if [[ "$TEAM_BATCH_CLIENT" == linux ]]; then
  export ACC_LINUX_REPORT_DIR="$PWD/team-batch/source"
  bash acceptance/ci/linux_desktop_smoke.sh --prepare
  bash acceptance/ci/linux_desktop_smoke.sh --startup
elif [[ "$TEAM_BATCH_CLIENT" == linux-package ]]; then
  bash acceptance/ci/linux_desktop_smoke.sh --package
  pkgdir=client/release/unversioned/client/linux-x64
  cp "$pkgdir/build-info.json" team-batch/
  python3 -c 'import json,os; assert json.load(open("team-batch/build-info.json"))["commitSha"] == os.environ["TEAM_BATCH_SHA"]'
  deb=("$pkgdir"/*.deb)
  [[ ${#deb[@]} == 1 && -s ${deb[0]} ]]
  package_url="$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/team-test-batch/$CI_JOB_ID/$(basename "${deb[0]}")"
  curl --fail --silent --show-error --output /dev/null --header "JOB-TOKEN: $CI_JOB_TOKEN" --upload-file "${deb[0]}" "$package_url"
  export TEAM_BATCH_PACKAGE_URL="$package_url"
fi
locks="$HOME/.kwork-locks"
mkdir -p "$locks"
exec 9>>"$locks/lab.lock"
flock -w "${ACC_LOCK_WAIT:-10800}" 9 || exit 75
printf '%s\n' "Team 批次 $CI_PIPELINE_ID（$TEAM_BATCH_SHA）" > "$locks/lab.owner"
trap 'rm -f "$locks/lab.owner"' EXIT
ACC_LOCK_HELD=1 ACC_DEPLOY_REF="$TEAM_BATCH_SHA" sh acceptance/ci/lab_deploy.sh
if [[ "$TEAM_BATCH_CLIENT" == linux-package ]]; then
  docker run --rm --init --memory 2g --shm-size 256m --user "$(id -u):$(id -g)" \
    -e HOME=/tmp -e LANGUAGE=zh_CN:zh -v "$PWD/${deb[0]}:/input.deb:ro" \
    -v "$PWD/team-batch:/output" -v "$PWD/acceptance/ci/linux_packaged_probe.mjs:/probe.mjs:ro" \
    kwork-desktop-linux:acceptance bash -eu -c '
      dpkg-deb -x /input.deb /tmp/installed
      dbus-run-session -- xvfb-run -a bash -eu -c "\
        /tmp/installed/opt/Kwork/Kwork --no-sandbox --disable-gpu --remote-debugging-port=9222 >/output/desktop.log 2>&1 & \
        node /probe.mjs \$!"
    '
fi
export BATCH_SERVER_SHA=$(git -C "$HOME/kwork-lab/repo" rev-parse HEAD)
[[ "$BATCH_SERVER_SHA" == "$TEAM_BATCH_SHA" ]]
export BATCH_CHECKOUT_SHA=$(git rev-parse HEAD)
[[ "$BATCH_CHECKOUT_SHA" == "$TEAM_BATCH_SHA" ]]
python3 - <<'PY'
import json
import os
from pathlib import Path

receipt = {
    "project": os.environ["CI_PROJECT_PATH"],
    "pipeline_id": os.environ["CI_PIPELINE_ID"],
    "job_id": os.environ["CI_JOB_ID"],
    "server_sha": os.environ["BATCH_SERVER_SHA"],
    "client_mode": os.environ["TEAM_BATCH_CLIENT"],
    "client_sha": os.environ["BATCH_CHECKOUT_SHA"] if os.environ["TEAM_BATCH_CLIENT"] != "none" else None,
    "linux_package_url": os.environ.get("TEAM_BATCH_PACKAGE_URL"),
}
Path("team-batch/ready.json").write_text(json.dumps(receipt, indent=2) + "\n")
PY
