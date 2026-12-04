// Modified by the Kwork project.
import { MACOS_UPDATE_RELAUNCH_ARG } from './updateRelaunchSafety';

/**
 * Adapted from Cindy v0.1.140. The detached updater waits for the old app,
 * validates and swaps the bundle, then checks that the new process started.
 */
type MacUpdateScriptParams = {
  pid: number;
  appPath: string;
  zipPath: string;
  version: string;
  sha256: string;
  arch: string;
  lockFilePath: string;
  logPath: string;
};

function shell(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function escapeEre(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildMacOSUpdateScript(params: MacUpdateScriptParams): string {
  const { pid, appPath, zipPath, version, sha256, arch, lockFilePath, logPath } = params;
  const bundlePattern = shell('^' + escapeEre(appPath + '/'));
  const executablePattern = shell('^' + escapeEre(appPath + '/Contents/MacOS/'));
  return `#!/bin/bash
set -e
APP=${shell(appPath)}
ZIP=${shell(zipPath)}
VERSION=${shell(version)}
SHA256=${shell(sha256)}
ARCH=${shell(arch)}
LOCK=${shell(lockFilePath)}
OLD_PID=${pid}
exec >> ${shell(logPath)} 2>&1

# Stage beside the installed bundle so both renames stay on its volume.
STAGE=$(/usr/bin/mktemp -d "$(dirname "$APP")/.kwork-update.XXXXXXXX")
BACKUP="$STAGE/previous.app"
NEW="$STAGE/$(basename "$APP")"
CANDIDATE_INSTALLED=0
VERIFIED=0

rollback() {
  result=$?
  trap - EXIT
  if [ "$VERIFIED" -eq 0 ] && [ -d "$BACKUP" ]; then
    if [ "$CANDIDATE_INSTALLED" -eq 1 ]; then
      /bin/mv "$APP" "$STAGE/failed.app" || {
        echo "Rollback blocked. Original bundle preserved at $BACKUP"
        /bin/rm -f "$LOCK"
        exit 1
      }
    fi
    /bin/mv "$BACKUP" "$APP" || {
      echo "Rollback blocked. Original bundle preserved at $BACKUP"
      /bin/rm -f "$LOCK"
      exit 1
    }
    /bin/rm -f "$LOCK"
    /usr/bin/open "$APP" || true
  elif [ "$VERIFIED" -eq 0 ] && ! /bin/kill -0 "$OLD_PID" 2>/dev/null; then
    /bin/rm -f "$LOCK"
    /usr/bin/open "$APP" || true
  fi
  /bin/rm -f "$LOCK" "$0"
  /bin/rmdir "$(dirname "$0")" 2>/dev/null || true
  /bin/rm -rf "$STAGE"
  exit "$result"
}
trap rollback EXIT

for ((waited=0; waited<135; waited++)); do
  if ! /bin/kill -0 "$OLD_PID" 2>/dev/null; then break; fi
  if [ "$waited" -eq 120 ]; then /bin/kill -9 "$OLD_PID" 2>/dev/null || true; fi
  sleep 1
done
if /bin/kill -0 "$OLD_PID" 2>/dev/null; then exit 1; fi
printf 'updating\\n' > "$LOCK"

DIGEST=$(/usr/bin/shasum -a 256 "$ZIP")
[ "\${DIGEST%% *}" = "$SHA256" ]
/usr/bin/ditto -x -k "$ZIP" "$STAGE"
[ -d "$NEW" ] && [ ! -L "$NEW" ]
/usr/bin/codesign --verify --deep --strict "$NEW"
OLD_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Contents/Info.plist")
NEW_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$NEW/Contents/Info.plist")
[ "$OLD_ID" = "$NEW_ID" ]
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$NEW/Contents/Info.plist")" = "$VERSION" ]
EXECUTABLE=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$NEW/Contents/Info.plist")
[ "$EXECUTABLE" = "$(basename "$EXECUTABLE")" ]
/usr/bin/lipo "$NEW/Contents/MacOS/$EXECUTABLE" -verify_arch "$ARCH"

# The Electron helpers can outlive the old main PID. Match only this bundle.
for pid in $(/usr/bin/pgrep -f ${bundlePattern} || true); do
  /bin/kill -TERM "$pid" 2>/dev/null || true
done
for ((waited=0; waited<5; waited++)); do
  if ! /usr/bin/pgrep -f ${bundlePattern} >/dev/null; then break; fi
  sleep 1
done
for pid in $(/usr/bin/pgrep -f ${bundlePattern} || true); do
  /bin/kill -9 "$pid" 2>/dev/null || true
done

/bin/mv "$APP" "$BACKUP"
/bin/mv "$NEW" "$APP"
CANDIDATE_INSTALLED=1
/bin/rm -f "$LOCK"
OPEN_STATUS=0
/usr/bin/open "$APP" --args ${MACOS_UPDATE_RELAUNCH_ARG} || OPEN_STATUS=$?
for ((waited=0; waited<30; waited++)); do
  if /usr/bin/pgrep -f ${executablePattern} >/dev/null; then
    VERIFIED=1
    /bin/rm -f "$ZIP"
    echo "Updated to $VERSION"
    exit 0
  fi
  if [ "$waited" -eq 15 ] && [ "$OPEN_STATUS" -ne 0 ]; then
    /usr/bin/open "$APP" --args ${MACOS_UPDATE_RELAUNCH_ARG} || true
  fi
  sleep 1
done
echo 'New application did not start. Restoring previous bundle.'
exit 1
`;
}
