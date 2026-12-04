#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
EXPORT="$ROOT/deploy/production/offline/export-release.sh"
DDL_GATE="$ROOT/scripts/smoke/ddl_gate.sh"
MVP_SMOKE="$ROOT/scripts/smoke/smoke_mvp_all.sh"
DOCKERFILE="$ROOT/deploy/docker/Dockerfile"
SQL="$ROOT/deploy/production/sql/init-databases.sql"
CP_SCHEMA="$ROOT/deploy/production/sql/init-schema-control.sql"
NODE_SCHEMA="$ROOT/deploy/production/sql/init-schema-node.sql"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_contains() { grep -Fq -- "$2" "$1" || fail "$1 does not contain: $2"; }
assert_not_contains() { ! grep -Eqi -- "$2" "$1" || fail "$1 unexpectedly contains: $2"; }

bash -n "$EXPORT"
bash -n "$DDL_GATE"
bash -n "$MVP_SMOKE"
[[ -f $SQL ]] || fail "missing $SQL"
[[ -f $CP_SCHEMA ]] || fail "missing $CP_SCHEMA"
[[ -f $NODE_SCHEMA ]] || fail "missing $NODE_SCHEMA"

assert_contains "$EXPORT" 'bun install --frozen-lockfile'
assert_contains "$EXPORT" 'bun run build'
assert_contains "$DOCKERFILE" 'COPY --from=maker-bundles-build /opt/awb/client/packages/maker-cc-manager/dist/cc-mgr.mjs'
assert_not_contains "$EXPORT" 'maker-[a-z-]+ bundle'
assert_contains "$EXPORT" 'docker run --rm --entrypoint claude "$NODE_TAG" --version'
assert_contains "$EXPORT" 'ACTUAL_CLAUDE_CODE_VERSION == "$EXPECTED_CLAUDE_CODE_VERSION"'
assert_contains "$EXPORT" 'docker run --rm --entrypoint /opt/awb/codex/packages/standalone/current/codex "$NODE_TAG" --version'
assert_contains "$EXPORT" 'ACTUAL_CODEX_VERSION == "$EXPECTED_CODEX_VERSION"'
assert_contains "$DOCKERFILE" 'ARG CLAUDE_CODE_VERSION='
assert_contains "$DOCKERFILE" '@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}'
assert_contains "$DOCKERFILE" 'ARG CODEX_VERSION='
assert_contains "$DOCKERFILE" 'ARG CODEX_SHA256='
assert_not_contains "$DOCKERFILE" 'AWB_CLAUDE_BIN=claude'
assert_contains "$EXPORT" 'deploy/production/sql/'
assert_contains "$EXPORT" 'git status --porcelain'
assert_contains "$EXPORT" '--allow-dirty'
assert_contains "$EXPORT" "-name '*.sh'"
assert_contains "$DDL_GATE" 'test_mysql_1_1_to_1_2_migration.py'
assert_contains "$DDL_GATE" 'require_mysql || exit 1'
assert_contains "$DDL_GATE" 'PYTHON="${PYTHON:-python}"'
assert_contains "$DDL_GATE" 'if ! run_migration_gate "$role"'
assert_contains "$DDL_GATE" 'UPDATE_BASELINES'
assert_contains "$MVP_SMOKE" 'bash scripts/smoke/ddl_gate.sh'
assert_contains "$SQL" 'CREATE DATABASE IF NOT EXISTS kwork_control'
assert_contains "$SQL" 'CREATE DATABASE IF NOT EXISTS kwork_node_01'
assert_contains "$CP_SCHEMA" 'CREATE TABLE IF NOT EXISTS schema_meta'
assert_contains "$CP_SCHEMA" 'CREATE TABLE IF NOT EXISTS users'
assert_contains "$NODE_SCHEMA" 'CREATE TABLE IF NOT EXISTS operators'
assert_contains "$NODE_SCHEMA" 'CREATE TABLE IF NOT EXISTS sessions'
assert_not_contains "$EXPORT" 'mysql:8\.0\.40|mysql-8\.0\.40'
assert_not_contains "$EXPORT" 'docker[[:space:]]+pull'

printf 'PASS: release scripts\n'
