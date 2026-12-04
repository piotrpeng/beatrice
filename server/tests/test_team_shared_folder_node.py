"""节点上共享文件夹的同步（awb_node/team/shared_folder.py + shared_folder_worker.py）：拉取、传回、冲突时三方合并或
另存副本、忽略的文件、软链、老目录头一回、上次没传上去的下次补传。控制面换成内存里的假实现（同样的基线规则）。"""

from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import tracemalloc
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Iterator
from urllib.parse import parse_qs, urlsplit

import pytest

from awb_node.team import shared_folder
from awb_node.team.runner import CPError

RID = "tpr_1"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class FakeCP:
    """控制面的共享文件夹：路径 → 内容。PUT / DELETE 带 base，对不上回 409（和 project_files.write_file 一样）。"""

    def __init__(self, files: dict[str, bytes] | None = None) -> None:
        self.files = dict(files or {})
        self.dirs: list[str] = []
        self.puts: list[tuple[str, str]] = []
        self.fail_puts = False
        self.downloads = self.streamed = 0

    @staticmethod
    def _args(path: str) -> dict[str, str]:
        return {k: v[0] for k, v in parse_qs(urlsplit(path).query).items()}

    def get_json(self, path: str) -> dict:
        files = [{"path": p, "kind": "file", "sha256": sha(d), "size_bytes": len(d)} for p, d in sorted(self.files.items())]
        return {"files": files + [{"path": d, "kind": "dir", "sha256": "", "size_bytes": 0} for d in self.dirs]}

    @contextmanager
    def open_stream(self, path: str) -> Iterator[tuple[int, io.BytesIO]]:
        data = self.files[self._args(path)["path"]]
        self.downloads += 1
        yield len(data), io.BytesIO(data)

    def _check(self, where: str, base: str) -> None:
        current = sha(self.files[where]) if where in self.files else ""
        if current != ("" if base == "none" else base):
            raise CPError("conflict", "team_project_file_conflict", 409, {"sha256": current})

    def put_stream(self, path: str, body: io.BufferedIOBase, size: int) -> dict:
        data = b""
        while chunk := body.read(64 * 1024):  # 和 urllib 一样一块一块读
            data += chunk
        assert len(data) == size
        self.streamed += 1
        return self.put_bytes(path, data)

    def put_bytes(self, path: str, data: bytes) -> dict:
        if self.fail_puts:
            raise CPError("control plane unreachable", "cp_unreachable")
        a = self._args(path)
        self._check(a["path"], a["base"])
        self.files[a["path"]] = data
        self.puts.append((a["path"], a.get("conflict_of", "")))
        return {}

    def delete(self, path: str) -> dict:
        a = self._args(path)
        self._check(a["path"], a["base"])
        del self.files[a["path"]]
        return {}


@pytest.fixture
def env(tmp_path: Path) -> SimpleNamespace:
    ws = tmp_path / "ws"
    ws.mkdir()
    payload = {"run_id": "trun_1", "employee": {"name": "Eve"},
               "workspace": {"type": "shared", "resource_id": RID, "workspace": "tp-a-b"}}
    return SimpleNamespace(settings=SimpleNamespace(data_dir=tmp_path / "data"), ws=ws, payload=payload,
                           op=SimpleNamespace(unix_uid=None, unix_gid=None))


def files(ws: Path) -> dict[str, bytes]:
    return {p.relative_to(ws).as_posix(): p.read_bytes() for p in sorted(ws.rglob("*")) if p.is_file()}


def pull(env, cp):  # noqa: ANN001, ANN201
    return shared_folder.pull(env.settings, cp, env.op, env.payload, env.ws)


def push(env, cp, shared):  # noqa: ANN001, ANN201
    return shared_folder.push(env.settings, cp, env.op, env.payload, env.ws, shared)


def test_private_chat_loads_project_snapshot_and_retains_its_draft(env: SimpleNamespace) -> None:
    env.payload["chat_id"] = "tchat_private"
    cp = FakeCP({"project.txt": b"project"})
    pull(env, cp)
    assert (env.ws / "project.txt").read_bytes() == b"project"
    (env.ws / "project.txt").write_bytes(b"private draft")
    pull(env, cp)
    assert (env.ws / "project.txt").read_bytes() == b"private draft"
    assert cp.files == {"project.txt": b"project"}
    assert cp.puts == []


def test_new_task_draft_catches_up_public_legacy_workspace_once(env: SimpleNamespace) -> None:
    legacy_name = "tp-1234567890-0123456789"
    legacy = env.ws.with_name(legacy_name)
    legacy.mkdir()
    (legacy / "edited.md").write_bytes(b"pending edit")
    (legacy / "old-private-link").symlink_to(env.ws / "private")
    cp = FakeCP({"edited.md": b"old", "new.md": b"shared"})
    shared_folder.save_state(env.settings, env.op, legacy_name, RID, {"edited.md": sha(b"old")}, {})
    env.payload["workspace"].update(workspace="team-shared-task-one", legacy_shared_workspace=legacy_name)

    cp.fail_puts = True
    with pytest.raises(shared_folder.SyncError):
        pull(env, cp)
    assert files(env.ws) == {} and (legacy / "edited.md").read_bytes() == b"pending edit"
    cp.fail_puts = False
    pull(env, cp)
    assert files(env.ws) == {"edited.md": b"pending edit", "new.md": b"shared"}
    (legacy / "edited.md").write_bytes(b"later local change")
    second = env.ws.with_name("second-task")
    second.mkdir()
    env.payload["workspace"]["workspace"] = "team-shared-task-two"
    shared_folder.pull(env.settings, cp, env.op, env.payload, second)
    assert files(second) == files(env.ws)
    assert cp.puts == [("edited.md", "")]


def test_pull_then_push_adds_changes_and_deletes(env: SimpleNamespace) -> None:
    cp = FakeCP({"a.md": b"one\n", "docs/b.txt": b"b", "old.txt": b"x"})
    cp.dirs = ["empty"]
    shared = pull(env, cp)
    assert files(env.ws) == {"a.md": b"one\n", "docs/b.txt": b"b", "old.txt": b"x"} and (env.ws / "empty").is_dir()
    # 别人删掉的文件，下次拉取时工位里也没了
    cp.files["gone.txt"] = b"g"
    shared = pull(env, cp)
    del cp.files["gone.txt"]
    shared = pull(env, cp)
    assert not (env.ws / "gone.txt").exists()
    (env.ws / "a.md").write_text("two\n")
    (env.ws / "new" ).mkdir()
    (env.ws / "new" / "c.csv").write_text("1,2")
    (env.ws / "old.txt").unlink()
    result = push(env, cp, shared)
    assert result == {"ok": True, "applied": 3, "merged": 0, "copies": [], "skipped": []}
    assert cp.files == {"a.md": b"two\n", "docs/b.txt": b"b", "new/c.csv": b"1,2"}
    # 没改什么就什么都不传
    cp.puts.clear()
    assert push(env, cp, pull(env, cp))["applied"] == 0 and cp.puts == []


def test_conflicting_text_is_merged_and_the_rest_saved_as_copies(
    env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The node can see a linked checkout without its host-side Git metadata.
    checkout = env.ws.parent / "linked-checkout"
    checkout.mkdir()
    (checkout / ".git").write_text("gitdir: missing-host-worktree", encoding="utf-8")
    monkeypatch.chdir(checkout)
    base = b"line1\nline2\nline3\nline4\nline5\n"
    cp = FakeCP({"notes.md": base, "plan.md": b"v1\n", "sheet.xlsx": b"\x00bin1"})
    shared = pull(env, cp)
    # 别人在这次运行期间改了三份文件
    cp.files["notes.md"] = base.replace(b"line5", b"LINE5 by Bo")
    cp.files["plan.md"] = b"v2 by Bo\n"
    cp.files["sheet.xlsx"] = b"\x00bin2"
    (env.ws / "notes.md").write_bytes(base.replace(b"line1", b"LINE1 by Eve"))
    (env.ws / "plan.md").write_bytes(b"v2 by Eve\n")
    (env.ws / "sheet.xlsx").write_bytes(b"\x00bin3")
    result = push(env, cp, shared)
    assert result["ok"] and result["merged"] == 1 and result["applied"] == 0
    assert cp.files["notes.md"] == b"LINE1 by Eve\nline2\nline3\nline4\nLINE5 by Bo\n"
    assert cp.files["plan.md"] == b"v2 by Bo\n" and cp.files["plan（Eve 的版本）.md"] == b"v2 by Eve\n"
    assert cp.files["sheet.xlsx"] == b"\x00bin2" and cp.files["sheet（Eve 的版本）.xlsx"] == b"\x00bin3"
    assert sorted(c["copy"] for c in result["copies"]) == ["plan（Eve 的版本）.md", "sheet（Eve 的版本）.xlsx"]
    assert ("plan（Eve 的版本）.md", "plan.md") in cp.puts
    # 第二个副本不覆盖第一个
    shared = pull(env, cp)
    cp.files["plan.md"] = b"v3 by Bo\n"
    (env.ws / "plan.md").write_bytes(b"v3 by Eve\n")
    assert push(env, cp, shared)["copies"] == [{"path": "plan.md", "copy": "plan（Eve 的版本 2）.md"}]


def test_others_change_wins_over_my_delete(env: SimpleNamespace) -> None:
    cp = FakeCP({"a.txt": b"1"})
    shared = pull(env, cp)
    cp.files["a.txt"] = b"2"
    (env.ws / "a.txt").unlink()
    result = push(env, cp, shared)
    assert cp.files == {"a.txt": b"2"} and result["skipped"] == [{"path": "a.txt", "reason": "changed_by_others"}]
    pull(env, cp)
    assert files(env.ws) == {"a.txt": b"2"}


def test_ignored_files_and_symlinks_are_not_uploaded(env: SimpleNamespace, tmp_path: Path) -> None:
    cp = FakeCP()
    shared = pull(env, cp)
    secret = tmp_path / "secret.txt"
    secret.write_text("root only")
    (env.ws / "link.txt").symlink_to(secret)
    (env.ws / "dirlink").symlink_to(tmp_path)
    for rel in ("node_modules/x.js", ".git/config", "~$book.xlsx", ".~lock.a.odt#", "__pycache__/a.pyc", "ok.txt"):
        (env.ws / rel).parent.mkdir(parents=True, exist_ok=True)
        (env.ws / rel).write_text("x")
    result = push(env, cp, shared)
    assert cp.files == {"ok.txt": b"x"} and result["applied"] == 1


def test_old_directory_without_a_base_uploads_its_files_once(env: SimpleNamespace) -> None:
    """老目录资源头一回：没有基线，工位里的文件按新增传；共享文件夹里同名不同内容的另存副本。"""
    cp = FakeCP({"rtl/top.v": b"module top;\n"})
    (env.ws / "rtl").mkdir()
    (env.ws / "rtl" / "top.v").write_text("module top;\n")
    (env.ws / "mine.txt").write_text("only here")
    (env.ws / "readme.md").write_text("edited")
    cp.files["readme.md"] = b"seeded"
    pull(env, cp)
    assert cp.files["mine.txt"] == b"only here" and cp.files["readme（Eve 的版本）.md"] == b"edited"
    assert files(env.ws) == cp.files
    cp.puts.clear()
    pull(env, cp)
    assert cp.puts == []


def test_changes_that_failed_to_upload_are_sent_on_the_next_run(env: SimpleNamespace) -> None:
    cp = FakeCP({"a.txt": b"1"})
    shared = pull(env, cp)
    (env.ws / "a.txt").write_text("2")
    cp.fail_puts = True
    result = push(env, cp, shared)
    assert not result["ok"] and "a.txt" in result["error"] and cp.files["a.txt"] == b"1"
    cp.fail_puts = False
    pull(env, cp)
    assert cp.files["a.txt"] == b"2" and files(env.ws) == {"a.txt": b"2"}


def test_a_reset_workspace_does_not_delete_the_shared_folder(env: SimpleNamespace) -> None:
    """工位被回收后重建是空的：开始时不能把「本地没有」当成删除传上去。"""
    cp = FakeCP({"a.txt": b"1", "b.txt": b"2"})
    pull(env, cp)
    for p in env.ws.iterdir():
        p.unlink()
    pull(env, cp)
    assert cp.files == {"a.txt": b"1", "b.txt": b"2"} and files(env.ws) == cp.files


def test_worker_rejects_escaping_paths(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    import io
    import tarfile

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for name in ("../escaped.txt", "/abs.txt", "ok/fine.txt"):
            info = tarfile.TarInfo(name)
            info.size = 1
            tar.addfile(info, io.BytesIO(b"x"))
    done = subprocess.run(["python3", "-I", str(shared_folder.WORKER), "write", str(ws)], input=buf.getvalue(),
                          capture_output=True, check=True)
    assert json.loads(done.stdout) == {"written": 2}
    assert not (tmp_path / "escaped.txt").exists() and not Path("/abs.txt").exists()
    assert (ws / "ok" / "fine.txt").read_text() == "x" and (ws / "abs.txt").exists()


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0, reason="root 写入后交给 operator 的属主只能以 root 验")
def test_root_pulled_files_are_owned_and_writable_by_operator(env: SimpleNamespace) -> None:
    import shutil
    import tempfile

    uid = gid = 54321
    # pytest 的临时目录是 root 0700，operator 进不去；换一个 operator 走得到的工位（生产里工位在 operator 自己的目录下）
    base = Path(tempfile.mkdtemp(dir="/tmp"))
    try:
        os.chmod(base, 0o755)
        env.ws = base / "ws"
        env.ws.mkdir()
        os.chown(env.ws, uid, gid)
        env.op = SimpleNamespace(unix_uid=uid, unix_gid=gid)
        pull(env, FakeCP({"dir/f.txt": b"x"}))
        for p in (env.ws / "dir", env.ws / "dir" / "f.txt"):
            st = p.stat()
            assert (st.st_uid, st.st_gid) == (uid, gid), p

        def as_operator() -> None:
            os.setgid(gid)
            os.setuid(uid)

        probe = "cat dir/f.txt && echo y >> dir/f.txt && touch dir/new"
        r = subprocess.run(["sh", "-c", probe], cwd=env.ws, preexec_fn=as_operator, capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
    finally:
        shutil.rmtree(base, ignore_errors=True)


def test_failed_catch_up_upload_leaves_workspace_and_base_untouched(env: SimpleNamespace) -> None:
    """运行开始补传失败（配额满、PUT 一直失败）：不能再按共享端覆盖 / 删除工位，这些改动只在工位里有。"""
    cp = FakeCP({"a.txt": b"1"})
    pull(env, cp)
    (env.ws / "a.txt").write_text("mine")
    (env.ws / "new.txt").write_text("draft")
    cp.fail_puts = True
    with pytest.raises(shared_folder.SyncError):
        pull(env, cp)
    assert files(env.ws) == {"a.txt": b"mine", "new.txt": b"draft"} and cp.files == {"a.txt": b"1"}
    cp.fail_puts = False  # 下一次能传了：照常补传，基线没被错误推进
    pull(env, cp)
    assert cp.files == {"a.txt": b"mine", "new.txt": b"draft"} and files(env.ws) == cp.files


def test_synced_file_turned_into_symlink_is_not_deleted_upstream(env: SimpleNamespace, tmp_path: Path) -> None:
    """同步过的文件这次扫描读不到（换成软链）：不是用户删了，共享端的不删，下次开始也不拿共享端的覆盖它。"""
    cp = FakeCP({"a.txt": b"1", "b.txt": b"2"})
    shared = pull(env, cp)
    (tmp_path / "other").write_text("x")
    (env.ws / "a.txt").unlink()
    (env.ws / "a.txt").symlink_to(tmp_path / "other")
    result = push(env, cp, shared)
    assert cp.files == {"a.txt": b"1", "b.txt": b"2"} and result["applied"] == 0
    assert {"path": "a.txt", "reason": "link"} in result["skipped"]
    pull(env, cp)
    assert (env.ws / "a.txt").is_symlink()


def test_too_large_file_is_neither_deleted_upstream_nor_overwritten(env: SimpleNamespace,
                                                                   monkeypatch: pytest.MonkeyPatch) -> None:
    """同步过的小文件涨过 512MiB：扫描跳过它，push 不删共享端那份，pull 也不拿旧版覆盖本地的大文件。"""
    cp = FakeCP({"big.bin": b"small", "c.txt": b"c"})
    shared = pull(env, cp)
    (env.ws / "big.bin").write_bytes(b"now huge")
    real = shared_folder.scan

    def scan(settings, op, ws, known):  # noqa: ANN001, ANN202
        found = real(settings, op, ws, known)
        found["files"].pop("big.bin", None)
        found["skipped"].append({"path": "big.bin", "reason": "too_large"})
        return found

    monkeypatch.setattr(shared_folder, "scan", scan)
    result = push(env, cp, shared)
    assert cp.files["big.bin"] == b"small" and result["ok"]
    pull(env, cp)
    assert (env.ws / "big.bin").read_bytes() == b"now huge"


def test_content_changed_between_manifest_and_fetch_is_cached_under_its_real_hash(env: SimpleNamespace) -> None:
    """拿清单和取内容之间别人改了：缓存只按真实哈希存，基线记写进工位的那份。"""
    cp = FakeCP({"a.txt": b"v1"})
    old_sha = sha(b"v1")
    real_get = cp.open_stream

    def racing(path: str):  # noqa: ANN202
        cp.files["a.txt"] = b"v2"  # 清单是 v1，取的时候已经是 v2
        return real_get(path)

    cp.open_stream = racing  # type: ignore[method-assign]
    pull(env, cp)
    assert files(env.ws) == {"a.txt": b"v2"}
    assert shared_folder.cache_get(env.settings, old_sha) is None
    assert shared_folder.cache_get(env.settings, sha(b"v2")) == b"v2"
    cp.open_stream = real_get  # type: ignore[method-assign]
    cp.puts.clear()
    assert push(env, cp, pull(env, cp))["applied"] == 0 and cp.puts == []  # 基线对：不会把 v2 当成本地改动再传


def test_poisoned_cache_entry_is_dropped(env: SimpleNamespace) -> None:
    """旧版本按旧哈希存进去的错内容：读的时候对不上就删掉、当没命中。"""
    path = shared_folder._cache_dir(env.settings) / sha(b"v1")  # noqa: SLF001
    path.write_bytes(b"v2")
    assert shared_folder.cache_get(env.settings, sha(b"v1")) is None and not path.exists()


def test_pull_and_push_stream_file_contents_instead_of_holding_them(env: SimpleNamespace) -> None:
    """拉取、传回都边读边传：内存峰值和文件夹大小、单个文件大小都无关（以前整个文件夹在内存里攒两三份）。"""
    big = os.urandom(24 * 1024 * 1024)
    cp = FakeCP({f"f{i}.bin": os.urandom(2 * 1024 * 1024) for i in range(10)} | {"big.bin": big})
    expected = dict(cp.files)
    tracemalloc.start()
    try:
        shared = pull(env, cp)
        _, pulled_peak = tracemalloc.get_traced_memory()
        assert files(env.ws) == expected
        (env.ws / "big.bin").write_bytes(big[::-1])
        received: list[int] = []

        def drain(path: str, body: io.BufferedIOBase, size: int) -> dict:  # 假控制面收到的内容不留，不算进节点的内存
            n = 0
            while chunk := body.read(64 * 1024):
                n += len(chunk)
            received.append(n)
            return {}

        cp.put_stream = drain  # type: ignore[method-assign]
        tracemalloc.reset_peak()
        result = push(env, cp, shared)
        _, pushed_peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert result["ok"] and received == [len(big)]
    assert pulled_peak < 8 * 1024 * 1024, pulled_peak
    assert pushed_peak < 8 * 1024 * 1024, pushed_peak


def test_conflicting_large_file_is_saved_as_a_copy_read_again_from_the_workspace(env: SimpleNamespace) -> None:
    """超过合并上限的文件撞上 409：不合并，另存副本时重新从工位读一遍内容再传。"""
    size = shared_folder.MERGE_MAX_BYTES + 1
    cp = FakeCP({"big.dat": b"a" * size})
    shared = pull(env, cp)
    cp.files["big.dat"] = b"b" * size
    (env.ws / "big.dat").write_bytes(b"c" * size)
    result = push(env, cp, shared)
    assert result["ok"] and result["copies"] == [{"path": "big.dat", "copy": "big（Eve 的版本）.dat"}]
    assert cp.files["big.dat"] == b"b" * size and cp.files["big（Eve 的版本）.dat"] == b"c" * size


def test_cached_files_are_not_downloaded_again(env: SimpleNamespace) -> None:
    """同一份内容这台节点上已经下过（缓存按内容哈希）：工位重建后从缓存写，不再下载。"""
    cp = FakeCP({"a.txt": b"1", "b.txt": b"2"})
    pull(env, cp)
    assert cp.downloads == 2
    for p in env.ws.iterdir():
        p.unlink()
    pull(env, cp)
    assert cp.downloads == 2 and files(env.ws) == cp.files


def test_worker_dying_mid_write_fails_the_pull_with_its_own_error(env: SimpleNamespace,
                                                                monkeypatch: pytest.MonkeyPatch) -> None:
    """写工位的 worker 中途退出：拉取失败、报 worker 的错（不是「管道断了」），基线不前进，下次照常拉。"""
    cp = FakeCP({f"f{i}.bin": os.urandom(1024 * 1024) for i in range(8)})
    real = shared_folder._argv  # noqa: SLF001

    def dying(command: str, ws: Path) -> list[str]:
        if command != "write":
            return real(command, ws)
        return ["python3", "-c", "import sys; sys.stdin.buffer.read(1); sys.stderr.write('disk full'); sys.exit(3)"]

    monkeypatch.setattr(shared_folder, "_argv", dying)
    with pytest.raises(shared_folder.SyncError, match="disk full"):
        pull(env, cp)
    monkeypatch.setattr(shared_folder, "_argv", real)
    pull(env, cp)
    assert files(env.ws) == cp.files


def test_stuck_worker_is_killed_after_no_progress(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    """worker 卡住不读不写：超过没进展的时限就杀掉，拉取失败而不是一直挂着。"""
    monkeypatch.setattr(shared_folder, "WORKER_TIMEOUT", 0.5)
    monkeypatch.setattr(shared_folder, "WATCH_SEC", 0.1)
    monkeypatch.setattr(shared_folder, "_argv",
                        lambda command, ws: ["python3", "-c", "import time; time.sleep(60)"])
    with pytest.raises(shared_folder.SyncError):
        shared_folder._write(env.settings, FakeCP({"a.txt": b"x" * (4 * 1024 * 1024)}), env.op,  # noqa: SLF001
                             env.ws, RID, {"a.txt": sha(b"x" * (4 * 1024 * 1024))}, [], env.payload["run_id"])
