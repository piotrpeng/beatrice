"""Black-box offline exporter contracts, using real git and a fake Docker CLI."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile

import pytest

from awb_cp.node_upgrade import load_public_key, verify_signature


EXPORTER = Path(__file__).resolve().parents[2] / "deploy/production/offline/export-release.sh"
INIT_SQL = {"init-databases.sql", "init-schema-control.sql", "init-schema-node.sql"}
TARGET_SQL = {"alter-control-1.1.0-to-1.2.0.sql", "alter-node-1.1.0-to-1.2.0.sql"}
TAGS = ["kwork-control-plane:1.2.0", "kwork-execution-node:1.2.0"]
IDS = ["sha256:" + "a" * 64, "sha256:" + "b" * 64]


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def git(repo, *args):
    return subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True,
        encoding="utf-8", check=True, timeout=15,
    ).stdout.strip()


def shell_path(path):
    path = Path(path).resolve().as_posix()
    if os.name == "nt":
        return "/" + path[0].lower() + path[2:]
    return path


class ReleaseFixture:
    def __init__(self, root):
        self.repo = root / "repo"
        self.bin = root / "fake-bin"
        self.output = root / "output"
        self.log = root / "commands.log"
        self.manifest = root / "accepted manifest.json"
        self.env = os.environ.copy()
        self.env.update(FAKE_BIN=shell_path(self.bin), FAKE_LOG=shell_path(self.log))
        # BASH_ENV 指向的 rc 会在 bash 启动时改 PATH，把真 bun / docker 排到假命令前面。
        self.env.pop("BASH_ENV", None)
        self.repo.mkdir()
        write(self.repo / "deploy/production/offline/export-release.sh", EXPORTER.read_text(encoding="utf-8"))
        for asset in ("node-upgrader.compose.yml", "prepare-node-deployment.sh"):
            write(self.repo / "deploy/production/offline" / asset, (EXPORTER.parent / asset).read_text(encoding="utf-8"))
        write(self.repo / "deploy/docker/Dockerfile", "ARG CLAUDE_CODE_VERSION=2.1.280\nARG CODEX_VERSION=0.145.0\n")
        write(self.repo / "server/control-plane/frontend/package.json", "{}\n")
        self.signing_key = root / "release-signing.key"
        subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(self.signing_key)], check=True, capture_output=True)
        public_pem = subprocess.run(["openssl", "pkey", "-in", str(self.signing_key), "-pubout"], check=True, capture_output=True, text=True).stdout
        write(self.repo / "deploy/release-signing.pub", public_pem)
        self.env["AWB_RELEASE_SIGNING_KEY"] = shell_path(self.signing_key)
        for name in ("部署手册-生产总览.md", "部署手册-生产-CP.md", "部署手册-生产-Node.md"):
            write(self.repo / "docs/ops" / name, "Offline deployment\n")
        for name in INIT_SQL | TARGET_SQL | {
            "alter-control-0.3.0-to-1.0.0.sql", "alter-node-0.3.0-to-1.0.0.sql",
            "alter-control-1.0.0-to-1.1.0.sql", "alter-node-1.0.0-to-1.1.0.sql",
            "alter-control-1.1.0-to-1.2.0-rc.sql", "unrelated.sql",
        }:
            write(self.repo / "deploy/production/sql" / name, "SELECT 1;\n")
        write(self.bin / "docker", r'''#!/usr/bin/env bash
set -euo pipefail
{ printf 'docker'; printf '\t%s' "$@"; printf '\n'; } >> "$FAKE_LOG"
case "$1" in
  build) [[ ${FAIL_BUILD:-0} == 0 ]] ;;
  run)
    if [[ $4 == claude ]]; then printf '%s\n' "${FAKE_CLAUDE_VERSION:-2.1.280} (Claude Code)";
    else printf 'codex-cli %s\n' "${FAKE_CODEX_VERSION:-0.145.0}"; fi ;;
  image)
    if [[ $5 == *control-plane* ]]; then id="${FAKE_CONTROL_ID:-sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}";
    else id="${FAKE_NODE_ID:-sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb}"; fi
    if [[ $4 == '{{.Id}}' ]]; then printf '%s\n' "$id"; else printf '[]\n'; fi ;;
  save)
    tar -cf "$3" --files-from /dev/null ;;
  *) exit 91 ;;
esac
''')
        write(self.bin / "bun", r'''#!/usr/bin/env bash
set -euo pipefail
{ printf 'bun'; printf '\t%s' "$@"; printf '\n'; } >> "$FAKE_LOG"
[[ ${FAIL_BUILD:-0} == 0 ]]
''')
        for name in ("docker", "bun"):
            (self.bin / name).chmod(0o755)
        git(self.repo, "init", "-q")
        git(self.repo, "config", "user.name", "Offline test")
        git(self.repo, "config", "user.email", "offline@example.invalid")
        git(self.repo, "config", "core.autocrlf", "false")
        self.commit = self.checkpoint()
        self.accepted = {
            "version": "1.2.0", "commit": self.commit, "dirty": False,
            "images": [{"tag": tag, "id": image_id, "repo_digests": [], "archive": "old.tar"}
                       for tag, image_id in zip(TAGS, IDS)],
        }
        self.save_manifest()

    def checkpoint(self):
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-qm", "测试提交")
        return git(self.repo, "rev-parse", "HEAD")

    def save_manifest(self):
        write(self.manifest, json.dumps(self.accepted))

    def run(self, *args, version="1.2.0"):
        return subprocess.run(
            [shutil.which("bash"), "-c", 'export PATH="$FAKE_BIN:$PATH"; exec bash "$@"',
             "export-test", "deploy/production/offline/export-release.sh", "--output",
             shell_path(self.output), *args, version],
            cwd=self.repo, env=self.env, capture_output=True, text=True,
            encoding="utf-8", timeout=30,
        )

    def reuse(self, *args):
        self.env["FAIL_BUILD"] = "1"
        return self.run("--reuse-images-from", shell_path(self.manifest), *args)

    def commands(self):
        if not self.log.exists():
            return []
        return [line.split("\t") for line in self.log.read_text(encoding="utf-8").splitlines()]

    def release(self, version="1.2.0"):
        return self.output / f"kwork-release-{version}"


@pytest.fixture
def release(tmp_path):
    return ReleaseFixture(tmp_path)


def assert_ok(result):
    assert result.returncode == 0, result.stdout + result.stderr


def assert_rejected(release, result, reason):
    assert result.returncode != 0
    assert reason in result.stderr, result.stdout + result.stderr
    assert not release.release().exists()
    assert all(command[1] not in {"build", "save", "run"} for command in release.commands())


def test_2_2_exports_control_plane_upgrade(release):
    filename = "alter-control-2.1.0-to-2.2.0.sql"
    relative_path = Path("deploy/production/sql") / filename
    migration = (EXPORTER.parents[3] / relative_path).read_text(encoding="utf-8")
    write(release.repo / relative_path, migration)
    release.checkpoint()

    assert_ok(release.run(version="2.2.0"))
    sql = release.release("2.2.0") / "sql"
    assert {p.name for p in sql.iterdir()} == INIT_SQL | {filename}
    assert (sql / filename).read_text(encoding="utf-8") == migration


def test_default_exports_only_init_and_exact_target_sql(release):
    assert_ok(release.run("--tar"))
    folder = release.release()
    assert not (release.output / "package-ready.json").exists()
    assert {p.name for p in (folder / "sql").iterdir()} == INIT_SQL | TARGET_SQL
    assert (release.repo / "deploy/production/sql/alter-control-0.3.0-to-1.0.0.sql").exists()
    manifest = json.loads((folder / "manifest.json").read_text())
    assert manifest["commit"] == release.commit
    assert manifest["dirty"] is False
    assert [image["tag"] for image in manifest["images"]] == TAGS
    assert [image["id"] for image in manifest["images"]] == IDS
    commands = release.commands()
    assert [cmd[1:] for cmd in commands if cmd[0] == "bun"] == [["install", "--frozen-lockfile"], ["run", "build"]]
    assert len([cmd for cmd in commands if cmd[1] == "build"]) == 2
    assert len([cmd for cmd in commands if cmd[0] == "docker" and cmd[1] == "run"]) == 2
    for line in (folder / "SHA256SUMS").read_text().splitlines():
        digest, marker, filename = line[:64], line[64:66], line[66:]
        assert marker in {"  ", " *"}
        assert hashlib.sha256((folder / filename).read_bytes()).hexdigest() == digest
    with tarfile.open(str(folder) + ".tar.gz") as archive:
        names = set(archive.getnames())
        for artifact in ("manifest.json", "node-upgrader.compose.yml", "prepare-node-deployment.sh"):
            assert f"{folder.name}/{artifact}" in names
    node_tar = folder / "images/kwork-execution-node-1.2.0.tar"
    signature = (folder / "images/kwork-execution-node-1.2.0.tar.sig").read_text()
    public_key = load_public_key(release.repo / "deploy/release-signing.pub")
    verify_signature(public_key, "1.2.0", hashlib.sha256(node_tar.read_bytes()).hexdigest(), signature)
    builds = [cmd for cmd in commands if cmd[1] == "build"]
    assert all("AWB_SERVER_VERSION=1.2.0" in cmd for cmd in builds)


def test_missing_or_foreign_signing_key_is_rejected_before_build(release, tmp_path):
    release.env["AWB_RELEASE_SIGNING_KEY"] = shell_path(tmp_path / "missing.key")
    assert_rejected(release, release.run(), "release signing key not found")
    foreign = tmp_path / "foreign.key"
    subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(foreign)], check=True, capture_output=True)
    release.env["AWB_RELEASE_SIGNING_KEY"] = shell_path(foreign)
    assert_rejected(release, release.run(), "does not match deploy/release-signing.pub")


def test_version_with_no_target_alter_exports_three_init(release):
    assert_ok(release.run(version="2.0.0"))
    assert {p.name for p in (release.release("2.0.0") / "sql").iterdir()} == INIT_SQL


@pytest.mark.parametrize("role", ["control", "node"])
def test_single_role_target_alter_is_allowed(release, role):
    (release.repo / f"deploy/production/sql/alter-{role}-1.1.0-to-1.2.0.sql").unlink()
    release.checkpoint()
    assert_ok(release.run())
    remaining = TARGET_SQL - {f"alter-{role}-1.1.0-to-1.2.0.sql"}
    assert {p.name for p in (release.release() / "sql").iterdir()} == INIT_SQL | remaining


def test_reuse_accepted_images_tracks_packaging_commit_without_build(release):
    write(release.repo / "docs/ops/部署手册-生产总览.md", "Revised packaging instructions\n")
    write(release.repo / "deploy/production/sql/init-databases.sql", "SELECT 2;\n")
    packaging_commit = release.checkpoint()
    assert_ok(release.reuse("--tar"))
    folder = release.release()
    manifest = json.loads((folder / "manifest.json").read_text())
    assert manifest["commit"] == release.commit
    assert manifest["packaging_commit"] == packaging_commit
    assert manifest["dirty"] is False
    assert [image["id"] for image in manifest["images"]] == IDS
    assert {p.name for p in (folder / "sql").iterdir()} == INIT_SQL | TARGET_SQL
    commands = release.commands()
    assert all(cmd[0] == "docker" and cmd[1] != "build" for cmd in commands)
    assert [cmd[4] for cmd in commands if cmd[1] == "run"] == ["claude", "/opt/awb/codex/packages/standalone/current/codex"]
    assert [cmd[-1] for cmd in commands if cmd[1] == "save"] == TAGS
    for image in manifest["images"]:
        with tarfile.open(folder / image["archive"]) as archive:
            assert archive.getnames() == []


def test_reuse_allows_chinese_docs_with_git_quotepath_enabled(release):
    git(release.repo, "config", "core.quotepath", "true")
    write(release.repo / "docs/ops/部署手册-生产总览.md", "Updated deployment instructions\n")
    packaging_commit = release.checkpoint()
    quoted_paths = git(release.repo, "diff", "--name-only", release.commit, packaging_commit)
    assert quoted_paths.startswith('"docs/ops/')
    assert_ok(release.reuse())
    manifest = json.loads((release.release() / "manifest.json").read_text())
    assert manifest["commit"] == release.commit
    assert manifest["packaging_commit"] == packaging_commit
    assert manifest["dirty"] is False
    assert [image["id"] for image in manifest["images"]] == IDS
    assert git(release.repo, "config", "core.quotepath") == "true"
    commands = release.commands()
    assert all(cmd[0] == "docker" and cmd[1] != "build" for cmd in commands)
    assert [cmd[-1] for cmd in commands if cmd[1] == "save"] == TAGS


@pytest.mark.parametrize("path", [
    "AGENTS.md",
    ".agents/skills/kwork-release-notes/SKILL.md",
    ".agents/skills/kwork-release-notes/scripts/validate_notice.py",
])
def test_reuse_allows_development_rules_and_skills_diff(release, path):
    write(release.repo / path, "Updated development guidance\n")
    packaging_commit = release.checkpoint()
    assert_ok(release.reuse())
    manifest = json.loads((release.release() / "manifest.json").read_text())
    assert manifest["commit"] == release.commit
    assert manifest["packaging_commit"] == packaging_commit
    assert manifest["dirty"] is False
    assert [image["id"] for image in manifest["images"]] == IDS
    commands = release.commands()
    assert all(cmd[0] == "docker" and cmd[1] != "build" for cmd in commands)
    assert [cmd[-1] for cmd in commands if cmd[1] == "save"] == TAGS


@pytest.mark.parametrize("fault,reason", [
    ("version", "version mismatch"), ("dirty", "dirty must be false"),
    ("tag", "image tags"), ("duplicate", "image tags"),
    ("commit", "commit"), ("id", "image ID mismatch"),
    ("missing-id", "image ID"), ("dirty-string", "dirty must be false"),
])
def test_reuse_rejects_untrusted_manifest_or_changed_image(release, fault, reason):
    if fault == "version":
        release.accepted["version"] = "1.1.0"
    elif fault == "dirty":
        release.accepted["dirty"] = True
    elif fault == "dirty-string":
        release.accepted["dirty"] = "false"
    elif fault == "tag":
        release.accepted["images"][0]["tag"] = "kwork-control-plane:other"
    elif fault == "duplicate":
        release.accepted["images"][1] = release.accepted["images"][0]
    elif fault == "commit":
        release.accepted["commit"] = "f" * 40
    elif fault == "missing-id":
        del release.accepted["images"][0]["id"]
    elif fault == "id":
        release.env["FAKE_NODE_ID"] = "sha256:" + "c" * 64
    release.save_manifest()
    assert_rejected(release, release.reuse(), reason)


def test_reuse_rejects_dirty_current_tree_even_with_allow_dirty(release):
    write(release.repo / "docs/uncommitted.md", "Not committed\n")
    assert_rejected(release, release.reuse("--allow-dirty"), "dirty")


@pytest.mark.parametrize("path", [
    "deploy/docker/Dockerfile", "deploy/docker/entrypoint.sh", ".dockerignore",
    "server/control-plane/awb_cp/app.py", "server/execution-node/awb_node/app.py",
    "server/shared/awb_common/store.py", "server/control-plane/frontend/src/main.ts",
    "server/requirements.txt", "client/packages/maker-cc-manager/src/index.ts",
    "client/packages/maker-kwork-ssh/build.mjs", "client/packages/maker-shared/package.json",
    "client/package.json", "client/bun.lock", "client/bunfig.toml",
    "client/dependency-patches/sdk.patch", "client/apps/desktop/package.json",
])
def test_reuse_rejects_product_or_build_input_diff(release, path):
    target = release.repo / path
    write(target, (target.read_text(encoding="utf-8") if target.exists() else "") + "changed\n")
    release.checkpoint()
    assert_rejected(release, release.reuse(), "product/build inputs changed")


@pytest.mark.parametrize("engine", ["CLAUDE", "CODEX"])
@pytest.mark.parametrize("reuse", [False, True])
def test_engine_version_checks_still_gate_both_modes(release, engine, reuse):
    release.env[f"FAKE_{engine}_VERSION"] = "9.9.9"
    result = release.reuse() if reuse else release.run()
    assert result.returncode != 0
    assert "version mismatch" in result.stderr
    assert not any(cmd[1] == "save" for cmd in release.commands())


def test_formal_archive_records_digest_even_when_notification_fails(release):
    sender = Path("scripts/release/package-notice.mjs")
    write(release.repo / sender, (EXPORTER.parents[3] / sender).read_text(encoding="utf-8"))
    commit = release.checkpoint()
    release.env["KWORK_PACKAGE_WEBHOOK_URL"] = "http://127.0.0.1:1"
    run = release.run("--purpose", "release", "--tar")
    assert run.returncode != 0 and "仅重发" in run.stderr
    receipt = json.loads((release.output / "package-ready.json").read_text(encoding="utf-8"))
    payload = receipt["eventPayload"]
    assert payload["component"] == "server" and payload["commit"] == commit
    archive = release.output / "kwork-release-1.2.0.tar.gz"
    assert payload["files"] == [{"name": archive.name, "size": archive.stat().st_size,
                                 "sha256": hashlib.sha256(archive.read_bytes()).hexdigest()}]
