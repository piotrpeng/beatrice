"""桌面 host_upload / host_download 的 Server 端：以 operator 身份读写任意路径。

这里用裸 ``sh`` 代替沙箱跑读写脚本，验脚本本身的契约（错误码、原子落位、
覆盖保护、半截上传不落地）。真沙箱里的归属与越权在 test_server_download 的
root 用例里验。
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from awb_node.workspace import fs as fsmod
from awb_node.workspace import operator_fs

pytestmark = pytest.mark.skipif(os.name == "nt", reason="读写脚本是 POSIX sh")


ALICE = "/data/operators/alice"


def _spawn(argv: list[str]) -> subprocess.Popen:
    return subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def _read(target: Path) -> bytes:
    size, body = operator_fs.open_read(_spawn, str(target))
    data = b"".join(body)
    assert len(data) == size
    return data


def _put(target: Path, data: bytes, *, overwrite: bool = False, declared: int | None = None) -> dict:
    put = operator_fs.PutSession(_spawn, str(target), len(data) if declared is None else declared, overwrite)
    put.write(data)
    return put.finish()


def _code(fn) -> str:
    with pytest.raises(operator_fs.OperatorFsError) as exc:
        fn()
    return exc.value.code


def test_resolve_relative_against_workspace() -> None:
    root = Path("/data/operators/alice/workspaces/proj")
    assert operator_fs.resolve_target("out/a.png", root, ALICE) == f"{root}/out/a.png"
    assert operator_fs.resolve_target("../other/a", root, ALICE) == "/data/operators/alice/workspaces/other/a"
    assert operator_fs.resolve_target("/data/operators/alice/home/x", None, ALICE) == "/data/operators/alice/home/x"


@pytest.mark.parametrize("path", ["", "/", "rel/path"])
def test_resolve_rejects_missing_or_unanchored(path: str) -> None:
    with pytest.raises(fsmod.FsError) as exc:
        operator_fs.resolve_target(path, None, ALICE)
    assert exc.value.code == "fs_path_invalid"


@pytest.mark.parametrize("path", ["/tmp", "/tmp/a.png", "/var/tmp/x", "/data/../tmp/a"])
def test_resolve_rejects_private_tmp(path: str) -> None:
    with pytest.raises(fsmod.FsError) as exc:
        operator_fs.resolve_target(path, None, ALICE)
    assert exc.value.code == "fs_private_tmp"


def test_personal_root_under_tmp_is_still_reachable() -> None:
    # 沙箱把个人根挂在 tmpfs 之上，放在 /tmp 下也照样通。
    root = "/tmp/awb-test/operators/alice"
    assert operator_fs.resolve_target(f"{root}/home/a", None, root) == f"{root}/home/a"


def test_read_binary_roundtrip(tmp_path: Path) -> None:
    data = os.urandom(3 * operator_fs.CHUNK_BYTES + 17)
    (tmp_path / "a.bin").write_bytes(data)
    assert _read(tmp_path / "a.bin") == data
    (tmp_path / "empty").write_bytes(b"")
    assert _read(tmp_path / "empty") == b""


def test_read_errors(tmp_path: Path) -> None:
    assert _code(lambda: _read(tmp_path / "missing")) == "fs_not_found"
    assert _code(lambda: _read(tmp_path)) == "fs_not_file"


@pytest.mark.skipif(os.name != "nt" and os.geteuid() == 0, reason="root 无视文件权限位")
def test_read_permission_denied(tmp_path: Path) -> None:
    secret = tmp_path / "secret"
    secret.write_bytes(b"x")
    secret.chmod(0)
    assert _code(lambda: _read(secret)) == "fs_permission_denied"


def test_put_creates_parents_with_default_mode(tmp_path: Path) -> None:
    target = tmp_path / "deep" / "er" / "a.bin"
    data = os.urandom(operator_fs.CHUNK_BYTES + 5)
    assert _put(target, data) == {"path": str(target), "size": len(data), "written": True}
    assert target.read_bytes() == data
    assert target.stat().st_mode & 0o777 == 0o644
    assert [p.name for p in target.parent.iterdir()] == ["a.bin"]


def test_put_refuses_existing_without_overwrite(tmp_path: Path) -> None:
    target = tmp_path / "a.txt"
    target.write_bytes(b"old")
    assert _code(lambda: _put(target, b"new")) == "fs_exists"
    assert target.read_bytes() == b"old"


def test_put_overwrite_keeps_mode(tmp_path: Path) -> None:
    target = tmp_path / "run.sh"
    target.write_bytes(b"old")
    target.chmod(0o755)
    _put(target, b"new", overwrite=True)
    assert target.read_bytes() == b"new"
    assert target.stat().st_mode & 0o777 == 0o755


def test_put_refuses_directory_target(tmp_path: Path) -> None:
    (tmp_path / "d").mkdir()
    assert _code(lambda: _put(tmp_path / "d", b"x", overwrite=True)) == "fs_not_file"


def test_incomplete_put_leaves_target_untouched(tmp_path: Path) -> None:
    target = tmp_path / "a.txt"
    target.write_bytes(b"old")
    assert _code(lambda: _put(target, b"par", overwrite=True, declared=10)) == "fs_incomplete"
    assert target.read_bytes() == b"old"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["a.txt"]


def test_aborted_put_leaves_no_temp(tmp_path: Path) -> None:
    put = operator_fs.PutSession(_spawn, str(tmp_path / "a.bin"), 100, False)
    put.write(b"x" * 10)
    put.abort()
    assert list(tmp_path.iterdir()) == []


@pytest.mark.skipif(os.name != "nt" and os.geteuid() == 0, reason="root 无视文件权限位")
def test_put_into_readonly_dir_fails(tmp_path: Path) -> None:
    ro = tmp_path / "ro"
    ro.mkdir()
    ro.chmod(0o555)
    try:
        assert _code(lambda: _put(ro / "a", b"x")) == "fs_write_failed"
    finally:
        ro.chmod(0o755)


def test_team_host_transfer_stays_in_authorized_workdir(tmp_path):
    private = tmp_path / "one"
    other = tmp_path / "two"
    private.mkdir()
    other.mkdir()
    (private / "neighbor").symlink_to(other, target_is_directory=True)
    assert operator_fs.team_transfer_path("result.txt", private, str(tmp_path)) == str(private / "result.txt")
    for path in ("../two/result.txt", str(other / "result.txt"), "neighbor/result.txt"):
        with pytest.raises(fsmod.FsError) as error:
            operator_fs.team_transfer_path(path, private, str(tmp_path))
        assert error.value.code == "fs_path_forbidden"
