#!/usr/bin/env bash
set -euo pipefail

ALLOW_DIRTY=0
CREATE_TARBALL=0
PURPOSE=test
OUTPUT_PARENT=""
REUSE_MANIFEST=""

usage() {
  printf '%s\n' \
    'Usage: deploy/production/offline/export-release.sh [--purpose test|release] [--allow-dirty] [--tar] [--output DIR] [--reuse-images-from MANIFEST] VERSION' \
    '' 'Run from the repository root. Default: build images and verify both engine versions.' \
    'SQL: three init files plus ALTER files ending exactly in -to-VERSION.sql; zero ALTER files is allowed.' \
    'Reuse: require a clean tree and a clean same-version manifest with the two expected tags and exact current Docker image IDs.' \
    'Only packaging/docs/SQL/test/development-guidance (AGENTS.md, .agents/skills/*) changes since the image commit are allowed; no bun or image build runs.' \
    'Reuse still verifies Claude/Codex versions and runs docker save; commit stays the image commit, packaging_commit is HEAD.' \
    '--allow-dirty applies only to default builds. --tar also creates a .tar.gz archive.'
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
require_command() { command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"; }

while (($#)); do
  case "$1" in
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --tar) CREATE_TARBALL=1 ;;
    --purpose) shift; PURPOSE=${1:-}; [[ $PURPOSE == test || $PURPOSE == release ]] || die "invalid purpose";;
    --output)
      shift
      (($#)) || die "--output requires a directory"
      OUTPUT_PARENT=$1
      ;;
    --reuse-images-from)
      shift
      (($#)) || die "--reuse-images-from requires a manifest path"
      [[ -n $1 ]] || die "--reuse-images-from requires a manifest path"
      REUSE_MANIFEST=$1
      ;;
    -h|--help) usage; exit 0 ;;
    --*) die "unknown option: $1" ;;
    *)
      [[ -z ${VERSION:-} ]] || die "only one version may be specified"
      VERSION=$1
      ;;
  esac
  shift
done

[[ -n ${VERSION:-} ]] || { usage >&2; exit 2; }
[[ $VERSION =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ ]] || die "version contains unsupported characters: $VERSION"

if [[ $PURPOSE == release ]]; then
  ((CREATE_TARBALL && !ALLOW_DIRTY)) || die "formal release requires --tar and a clean checkout"
fi

require_command git
require_command node
if [[ -z $REUSE_MANIFEST ]]; then require_command bun; fi
require_command docker
require_command sha256sum
require_command openssl
require_command base64
if ((CREATE_TARBALL)); then require_command tar; fi

REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git repository"
[[ $(pwd -P) == "$(cd "$REPO_ROOT" && pwd -P)" ]] || die "run this script from the repository root"

# Node 镜像包要用发版私钥签名，管理端「节点升级」和执行器都只认签过名的包。私钥只在打包机上。
SIGNING_KEY=${AWB_RELEASE_SIGNING_KEY:-$HOME/.config/kwork/release-signing.key}
[[ -f $SIGNING_KEY ]] || die "release signing key not found: $SIGNING_KEY (set AWB_RELEASE_SIGNING_KEY)"
[[ $(openssl pkey -in "$SIGNING_KEY" -pubout) == "$(cat "$REPO_ROOT/deploy/release-signing.pub")" ]] \
  || die "release signing key does not match deploy/release-signing.pub"

COMMIT=$(git rev-parse HEAD)
PACKAGING_COMMIT=$COMMIT
if [[ -n $(git status --porcelain --untracked-files=normal) ]]; then
  DIRTY=true
  [[ -z $REUSE_MANIFEST ]] || die "reuse requires a clean git work tree; dirty packaging is not allowed"
  ((ALLOW_DIRTY)) || die "git work tree is dirty; commit changes or pass --allow-dirty"
else
  DIRTY=false
fi

# 默认落仓库根统一发版产物树 release/<版本>/server(与客户端共用同一棵版本树);
# --output 仍可指到别处(如外接盘)。
OUTPUT_PARENT=${OUTPUT_PARENT:-$REPO_ROOT/release/$VERSION/server}
mkdir -p "$OUTPUT_PARENT"
OUTPUT_PARENT=$(cd "$OUTPUT_PARENT" && pwd -P)
RELEASE_NAME="kwork-release-$VERSION"
RELEASE_DIR="$OUTPUT_PARENT/$RELEASE_NAME"
[[ ! -e $RELEASE_DIR ]] || die "release path already exists: $RELEASE_DIR"

CONTROL_TAG="kwork-control-plane:$VERSION"
NODE_TAG="kwork-execution-node:$VERSION"

if [[ -n $REUSE_MANIFEST ]]; then
  [[ -f $REUSE_MANIFEST ]] || die "reuse manifest not found: $REUSE_MANIFEST"
  reuse_manifest_path=$REUSE_MANIFEST
  if command -v cygpath >/dev/null 2>&1; then
    reuse_manifest_path=$(cygpath -w "$reuse_manifest_path")
  fi
  reuse_metadata=$(node - "$reuse_manifest_path" "$VERSION" "$CONTROL_TAG" "$NODE_TAG" <<'JS'
const fs = require('node:fs');
const fail = (message) => { console.error(`error: ${message}`); process.exit(1); };
let manifest;
try { manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); }
catch (error) { fail(`cannot read reuse manifest: ${error.message}`); }
if (!manifest || manifest.version !== process.argv[3]) fail('reuse manifest version mismatch');
if (manifest.dirty !== false) fail('reuse manifest dirty must be false');
if (typeof manifest.commit !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.commit)) fail('invalid reuse manifest commit');
const tags = process.argv.slice(4);
if (!Array.isArray(manifest.images) || manifest.images.length !== tags.length ||
    tags.some(tag => manifest.images.filter(image => image && image.tag === tag).length !== 1)) {
  fail('reuse manifest image tags must be exactly the two expected version tags');
}
const images = tags.map(tag => manifest.images.find(image => image.tag === tag));
if (images.some(image => typeof image.id !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(image.id))) {
  fail('invalid reuse manifest image ID');
}
console.log([manifest.commit, ...images.map(image => image.id)].join('\n'));
JS
  ) || die "reuse manifest validation failed"
  mapfile -t REUSE_METADATA <<< "$reuse_metadata"
  COMMIT=${REUSE_METADATA[0]}
  git cat-file -e "$COMMIT^{commit}" 2>/dev/null || die "reuse image commit is not available in this repository: $COMMIT"
  git merge-base --is-ancestor "$COMMIT" "$PACKAGING_COMMIT" \
    || die "reuse image commit must be an ancestor of packaging HEAD: $COMMIT"
  # Fail closed: only release packaging inputs may differ from the accepted image.
  changed_paths=$(git -c core.quotepath=false diff --name-only --no-renames "$COMMIT" "$PACKAGING_COMMIT" --) \
    || die "cannot compare reuse image commit with packaging commit"
  while IFS= read -r changed_path; do
    [[ -n $changed_path ]] || continue
    case "$changed_path" in
      docs/*|deploy/production/offline/*|deploy/production/sql/*|server/tests/*|acceptance/*|CHANGELOG.md|AGENTS.md|.agents/skills/*) ;;
      *) die "product/build inputs changed since reuse image commit: $changed_path" ;;
    esac
  done <<< "$changed_paths"
  for i in 0 1; do
    if ((i == 0)); then tag=$CONTROL_TAG; else tag=$NODE_TAG; fi
    current_id=$(docker image inspect --format '{{.Id}}' "$tag")
    [[ $current_id == "${REUSE_METADATA[$((i + 1))]}" ]] || die "reuse image ID mismatch for $tag"
  done
  printf 'Reusing verified images from %s (image commit %s).\n' "$REUSE_MANIFEST" "$COMMIT"
else
  printf 'Building Admin UI...\n'
  (cd "$REPO_ROOT/server/control-plane/frontend" && bun install --frozen-lockfile && bun run build)

  printf 'Building production images...\n'
  BUILD_ARGS=()
  if [[ -n ${AWB_BUILD_DEBIAN_MIRROR:-} ]]; then
    [[ $AWB_BUILD_DEBIAN_MIRROR == https://* ]] || die "AWB_BUILD_DEBIAN_MIRROR must use HTTPS"
    BUILD_ARGS+=(--build-arg "DEBIAN_MIRROR=$AWB_BUILD_DEBIAN_MIRROR")
  fi
  if [[ -n ${AWB_BUILD_PYTHON_INDEX:-} ]]; then
    [[ $AWB_BUILD_PYTHON_INDEX == https://* ]] || die "AWB_BUILD_PYTHON_INDEX must use HTTPS"
    BUILD_ARGS+=(--build-arg "PYTHON_PACKAGE_INDEX=$AWB_BUILD_PYTHON_INDEX")
  fi
  if [[ -n ${AWB_BUILD_NPM_REGISTRY:-} ]]; then
    [[ $AWB_BUILD_NPM_REGISTRY == http://* || $AWB_BUILD_NPM_REGISTRY == https://* ]] || die "AWB_BUILD_NPM_REGISTRY must be an http(s) URL"
    BUILD_ARGS+=(--build-arg "NPM_REGISTRY=${AWB_BUILD_NPM_REGISTRY%/}")
  fi
  BUILD_ARGS+=(--build-arg "AWB_SERVER_VERSION=$VERSION")
  for proxy_arg in HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do
    if [[ -n ${!proxy_arg:-} ]]; then
      BUILD_ARGS+=(--build-arg "$proxy_arg")
    fi
  done
  NODE_BUILD_ARGS=("${BUILD_ARGS[@]}")
  if [[ -n ${AWB_BUILD_OBSCURA_DIR:-} ]]; then
    [[ -f $AWB_BUILD_OBSCURA_DIR/obscura.tar.gz && -r $AWB_BUILD_OBSCURA_DIR/obscura.tar.gz ]] || die "Obscura archive is not readable"
    expected=$(sed -n 's/^ARG OBSCURA_SHA256=//p' "$REPO_ROOT/deploy/docker/Dockerfile")
    actual=$(sha256sum < "$AWB_BUILD_OBSCURA_DIR/obscura.tar.gz")
    [[ ${actual%% *} == "$expected" ]] || die "Obscura archive SHA256 does not match the Dockerfile pin"
    NODE_BUILD_ARGS+=(--build-context "obscura_source=$AWB_BUILD_OBSCURA_DIR")
  fi
  docker build --provenance=false "${BUILD_ARGS[@]}" -f "$REPO_ROOT/deploy/docker/Dockerfile" --target control-plane -t "$CONTROL_TAG" "$REPO_ROOT"
  docker build --provenance=false "${NODE_BUILD_ARGS[@]}" -f "$REPO_ROOT/deploy/docker/Dockerfile" --target execution-node -t "$NODE_TAG" "$REPO_ROOT"
fi

EXPECTED_CLAUDE_CODE_VERSION=$(sed -n 's/^ARG CLAUDE_CODE_VERSION=//p' "$REPO_ROOT/deploy/docker/Dockerfile")
[[ -n $EXPECTED_CLAUDE_CODE_VERSION ]] || die "CLAUDE_CODE_VERSION is not pinned in deploy/docker/Dockerfile"
ACTUAL_CLAUDE_CODE_VERSION=$(docker run --rm --entrypoint claude "$NODE_TAG" --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
[[ $ACTUAL_CLAUDE_CODE_VERSION == "$EXPECTED_CLAUDE_CODE_VERSION" ]] \
  || die "execution node Claude Code version mismatch: expected $EXPECTED_CLAUDE_CODE_VERSION, got ${ACTUAL_CLAUDE_CODE_VERSION:-unknown}"
printf 'Verified Claude Code %s in %s.\n' "$ACTUAL_CLAUDE_CODE_VERSION" "$NODE_TAG"

EXPECTED_CODEX_VERSION=$(sed -n 's/^ARG CODEX_VERSION=//p' "$REPO_ROOT/deploy/docker/Dockerfile")
[[ -n $EXPECTED_CODEX_VERSION ]] || die "CODEX_VERSION is not pinned in deploy/docker/Dockerfile"
ACTUAL_CODEX_VERSION=$(docker run --rm --entrypoint /opt/awb/codex/packages/standalone/current/codex "$NODE_TAG" --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
[[ $ACTUAL_CODEX_VERSION == "$EXPECTED_CODEX_VERSION" ]] \
  || die "execution node Codex version mismatch: expected $EXPECTED_CODEX_VERSION, got ${ACTUAL_CODEX_VERSION:-unknown}"
printf 'Verified Codex %s in %s.\n' "$ACTUAL_CODEX_VERSION" "$NODE_TAG"

cleanup() {
  if [[ -n ${STAGING_DIR:-} && -d ${STAGING_DIR:-} ]]; then rm -rf "$STAGING_DIR"; fi
}
trap cleanup EXIT
STAGING_DIR=$(mktemp -d "$OUTPUT_PARENT/${RELEASE_NAME}.staging.XXXXXX")
mkdir -p "$STAGING_DIR/images" "$STAGING_DIR/docs" "$STAGING_DIR/sql"
for asset in node-upgrader.compose.yml prepare-node-deployment.sh; do
  cp "$REPO_ROOT/deploy/production/offline/$asset" "$STAGING_DIR/$asset"
done

for doc in '部署手册-生产总览.md' '部署手册-生产-CP.md' '部署手册-生产-Node.md'; do
  cp "$REPO_ROOT/docs/ops/$doc" "$STAGING_DIR/docs/$doc"
done
for sql in init-databases.sql init-schema-control.sql init-schema-node.sql; do
  [[ -f $REPO_ROOT/deploy/production/sql/$sql ]] || die "required init SQL missing: $sql"
  cp "$REPO_ROOT/deploy/production/sql/$sql" "$STAGING_DIR/sql/"
done
shopt -s nullglob
for sql in "$REPO_ROOT/deploy/production/sql/"alter-*-to-"$VERSION".sql; do
  cp "$sql" "$STAGING_DIR/sql/"
done
shopt -u nullglob
printf '%s\n' "$VERSION" > "$STAGING_DIR/VERSION"

declare -a IMAGE_TAGS=("$CONTROL_TAG" "$NODE_TAG")
declare -a IMAGE_ARCHIVES=("images/kwork-control-plane-$VERSION.tar" "images/kwork-execution-node-$VERSION.tar")
declare -a IMAGE_IDS=()
declare -a IMAGE_REPO_DIGESTS=()
for i in "${!IMAGE_TAGS[@]}"; do
  tag=${IMAGE_TAGS[$i]}
  image_id=$(docker image inspect --format '{{.Id}}' "$tag")
  if [[ -n $REUSE_MANIFEST ]]; then
    [[ $image_id == "${REUSE_METADATA[$((i + 1))]}" ]] || die "reuse image ID mismatch for $tag before export"
  fi
  IMAGE_IDS+=("$image_id")
  IMAGE_REPO_DIGESTS+=("$(docker image inspect --format '{{json .RepoDigests}}' "$tag")")
done
for i in "${!IMAGE_TAGS[@]}"; do
  tag=${IMAGE_TAGS[$i]}
  archive="$STAGING_DIR/${IMAGE_ARCHIVES[$i]}"
  printf 'Saving %s...\n' "$tag"
  saved=0
  for attempt in 1 2 3; do
    rm -f "$archive"
    if docker save -o "$archive" "$tag" && [[ -s "$archive" ]]; then
      saved=1
      break
    fi
    printf 'Image export failed for %s (attempt %d/3).\n' "$tag" "$attempt" >&2
    sleep 2
  done
  ((saved)) || die "failed to export image after 3 attempts: $tag"
  if [[ -n $REUSE_MANIFEST ]]; then
    [[ $(docker image inspect --format '{{.Id}}' "$tag") == "${IMAGE_IDS[$i]}" ]] \
      || die "reuse image ID mismatch for $tag after export"
  fi
done

node_archive="$STAGING_DIR/images/kwork-execution-node-$VERSION.tar"
node_sha256=$(sha256sum "$node_archive" | cut -d' ' -f1)
printf 'kwork-execution-node:%s\n%s\n' "$VERSION" "$node_sha256" > "$STAGING_DIR/.signed-message"
openssl pkeyutl -sign -rawin -inkey "$SIGNING_KEY" -in "$STAGING_DIR/.signed-message" | base64 -w0 > "$node_archive.sig"
rm -f "$STAGING_DIR/.signed-message"
[[ -s $node_archive.sig ]] || die "failed to sign $node_archive"

export RELEASE_VERSION="$VERSION" RELEASE_COMMIT="$COMMIT" RELEASE_PACKAGING_COMMIT="$PACKAGING_COMMIT" RELEASE_DIRTY="$DIRTY" RELEASE_CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export RELEASE_IMAGE_TAGS="$(printf '%s\n' "${IMAGE_TAGS[@]}")"
export RELEASE_IMAGE_ARCHIVES="$(printf '%s\n' "${IMAGE_ARCHIVES[@]}")"
export RELEASE_IMAGE_IDS="$(printf '%s\n' "${IMAGE_IDS[@]}")"
export RELEASE_IMAGE_REPO_DIGESTS="$(printf '%s\n' "${IMAGE_REPO_DIGESTS[@]}")"
manifest_path="$STAGING_DIR/manifest.json"
if command -v cygpath >/dev/null 2>&1; then
  manifest_path=$(cygpath -w "$manifest_path")
fi
node - "$manifest_path" <<'JS'
const fs = require('node:fs');

const lines = (name) => process.env[name].split(/\r?\n/).filter(Boolean);
const tags = lines('RELEASE_IMAGE_TAGS');
const archives = lines('RELEASE_IMAGE_ARCHIVES');
const ids = lines('RELEASE_IMAGE_IDS');
const repoDigests = lines('RELEASE_IMAGE_REPO_DIGESTS');
const images = tags.map((tag, index) => ({
  tag,
  id: ids[index],
  repo_digests: JSON.parse(repoDigests[index]),
  archive: archives[index],
}));
const manifest = {
  version: process.env.RELEASE_VERSION,
  commit: process.env.RELEASE_COMMIT,
  packaging_commit: process.env.RELEASE_PACKAGING_COMMIT,
  dirty: process.env.RELEASE_DIRTY === 'true',
  created_at: process.env.RELEASE_CREATED_AT,
  images,
};
fs.writeFileSync(process.argv[2], `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
JS

if find "$STAGING_DIR" \( -type d \( -name data -o -name keys -o -name migration-export \) -o -type f \( -name '.env' -o \( -name '*.sh' ! -path "$STAGING_DIR/prepare-node-deployment.sh" \) \) \) -print -quit | grep -q .; then
  die "runtime data, env files, or scripts entered release staging directory"
fi

(cd "$STAGING_DIR" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv "$STAGING_DIR" "$RELEASE_DIR"
STAGING_DIR=""

if ((CREATE_TARBALL)); then
  TAR_PATH="$OUTPUT_PARENT/$RELEASE_NAME.tar.gz"
  [[ ! -e $TAR_PATH ]] || die "archive already exists: $TAR_PATH"
  tar -C "$OUTPUT_PARENT" -czf "$TAR_PATH" "$RELEASE_NAME"
  printf 'Created %s\n' "$TAR_PATH"
fi
printf 'Created %s\n' "$RELEASE_DIR"

if [[ $PURPOSE == release ]]; then
  node "$REPO_ROOT/scripts/release/package-notice.mjs" server "$RELEASE_DIR/manifest.json" "$TAR_PATH"
fi
