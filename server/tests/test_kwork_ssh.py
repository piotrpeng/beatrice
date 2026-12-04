"""Unit tests for the kwork_ssh per-operator host inventory (fs layer)."""

from __future__ import annotations

from pathlib import Path

import pytest

import awb_node.workspace.fs as fsmod
from awb_node.workspace.fs import (
    FsError,
    _ssh_secret_filename,
    add_ssh_host,
    add_ssh_project,
    get_ssh_host_secret,
    list_ssh_hosts,
    remove_ssh_host,
    remove_ssh_project,
    update_ssh_host,
)


def _ssh_secret_path(d: Path, host_id: str) -> Path:
    return d / "keys" / _ssh_secret_filename(host_id)


def _ssh_dir(tmp_path: Path) -> Path:
    d = tmp_path / "home" / ".ssh"
    d.mkdir(parents=True)
    return d


def test_writes_set_operator_ownership_at_creation(tmp_path: Path, monkeypatch) -> None:
    import awb_common.ownership as own

    d = _ssh_dir(tmp_path)
    modes: list[tuple[int | None, int | None, int | None]] = []
    real = own.chown_fd_to_operator

    def capture(fd: int, *, uid, gid, mode=None) -> None:  # noqa: ANN001
        modes.append((uid, gid, mode))
        real(fd, uid=None, gid=None, mode=mode)

    monkeypatch.setattr(own, "chown_fd_to_operator", capture)
    add_ssh_host(
        d,
        id="web-1",
        host="10.0.0.1",
        port=22,
        user="deploy",
        auth="key",
        secret="KEY",
        uid=30003,
        gid=30003,
    )

    assert modes.count((30003, 30003, 0o600)) == 2  # 密钥 + hosts.json
    assert (30003, 30003, 0o700) in modes  # keys/
    assert _ssh_secret_path(d, "web-1").stat().st_mode & 0o777 == 0o600
    assert (d / "hosts.json").stat().st_mode & 0o777 == 0o600
    assert (d / "keys").stat().st_mode & 0o777 == 0o700


def test_read_paths_do_not_modify_ownership(tmp_path: Path, monkeypatch) -> None:
    import awb_common.ownership as own

    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="KEY")

    def fail(*_args, **_kwargs) -> None:
        raise AssertionError("read path must not chown")

    monkeypatch.setattr(own, "chown_fd_to_operator", fail)
    assert list_ssh_hosts(d)[0]["id"] == "web-1"
    assert get_ssh_host_secret(d, id="web-1")["secret"] == "KEY"


@pytest.mark.parametrize("link", [".ssh", "keys"])
def test_symlinked_ssh_dir_is_refused_and_nothing_lands_outside(tmp_path: Path, link: str) -> None:
    """operator 把 ~/.ssh（或 keys/）换成指向别处的软链：root 的读写一律报错，被指向的目录里什么都不出现。"""
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    d = tmp_path / "home" / ".ssh"
    if link == ".ssh":
        d.parent.mkdir(parents=True)
        d.symlink_to(elsewhere)
    else:
        d.mkdir(parents=True)
        (d / "keys").symlink_to(elsewhere)
    with pytest.raises(FsError) as err:
        add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="KEY")
    assert err.value.code == "fs_path_escape"
    if link == ".ssh":
        with pytest.raises(FsError):
            list_ssh_hosts(d)
    assert list(elsewhere.iterdir()) == []


def test_symlinked_hosts_file_is_not_followed(tmp_path: Path) -> None:
    """hosts.json 本身被换成软链：读当成没有，写换掉的是链接本身，链接指向的文件原样不动。"""
    d = _ssh_dir(tmp_path)
    target = tmp_path / "victim.json"
    target.write_text("ORIGINAL")
    (d / "hosts.json").symlink_to(target)
    assert list_ssh_hosts(d) == []
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="KEY")
    assert target.read_text() == "ORIGINAL"
    assert not (d / "hosts.json").is_symlink() and list_ssh_hosts(d)[0]["id"] == "web-1"


def test_list_empty_when_no_inventory(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    assert list_ssh_hosts(d) == []


def test_add_key_list_update_remove(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(
        d, id="web-1", host="10.0.0.1", port=22,
        user="deploy", auth="key", secret="KEYDATA",
    )
    hosts = list_ssh_hosts(d)
    assert hosts[0]["id"] == "web-1"
    assert hosts[0]["host"] == "10.0.0.1"
    assert hosts[0]["auth"] == "key"
    # key material must never be exposed via list
    assert "KEYDATA" not in str(hosts)
    assert _ssh_secret_path(d, "web-1").read_text(encoding="utf-8") == "KEYDATA"

    update_ssh_host(
        d, id="web-1", host="10.0.0.9", port=2222,
        user="root", auth="key", secret="",
    )
    hosts = list_ssh_hosts(d)
    assert hosts[0]["host"] == "10.0.0.9"
    assert hosts[0]["port"] == 2222

    remove_ssh_host(d, id="web-1")
    assert list_ssh_hosts(d) == []
    assert not _ssh_secret_path(d, "web-1").exists()


def test_get_ssh_host_secret_returns_plaintext(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="password", secret="P@ss")
    detail = get_ssh_host_secret(d, id="web-1")
    assert detail["secret"] == "P@ss"
    assert detail["auth"] == "password"
    assert "P@ss" not in str(list_ssh_hosts(d))


def test_add_password_stores_secret_not_in_list(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(
        d, id="db", host="10.0.0.5", port=22,
        user="ops", auth="password", secret="P@ssw0rd",
    )
    hosts = list_ssh_hosts(d)
    assert hosts[0]["auth"] == "password"
    assert "P@ssw0rd" not in str(hosts)
    assert _ssh_secret_path(d, "db").read_text(encoding="utf-8") == "P@ssw0rd"


def test_update_can_rename_alias(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="旧名", host="h", port=22, user="u", auth="key", secret="KEY")
    update_ssh_host(d, id="旧名", host="h", port=22, user="u", auth="key", secret="", new_id="新名")
    hosts = list_ssh_hosts(d)
    assert hosts[0]["id"] == "新名"
    assert _ssh_secret_path(d, "新名").read_text(encoding="utf-8") == "KEY"
    assert not _ssh_secret_path(d, "旧名").exists()


def test_update_can_switch_auth_and_secret(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(
        d, id="a", host="h", port=22, user="u", auth="key", secret="KEY",
    )
    # switch to password (with new secret)
    update_ssh_host(d, id="a", host="h", port=22, user="u", auth="password", secret="PW")
    assert _ssh_secret_path(d, "a").read_text(encoding="utf-8") == "PW"
    hosts = list_ssh_hosts(d)
    assert hosts[0]["auth"] == "password"
    assert "PW" not in str(hosts)


def test_duplicate_and_missing(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="a", host="h", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="h", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        update_ssh_host(d, id="nope", host="h", port=22, user="u", auth="key", secret="")


def test_remove_is_idempotent(tmp_path: Path) -> None:
    """Deleting an absent host is a no-op, not an error.

    The settings panel can send the delete twice (a slow remote teardown invites
    a second click) or from a stale list; the second call must not surface as a
    failure for work that already succeeded.
    """
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="a", host="h", port=22, user="u", auth="key", secret="k")

    assert remove_ssh_host(d, id="a")["removed"] is True
    assert list_ssh_hosts(d) == []

    second = remove_ssh_host(d, id="a")
    assert second == {"id": "a", "removed": False}


def test_remove_unknown_host_clears_no_inventory(tmp_path: Path) -> None:
    """A no-op delete must leave the other hosts untouched."""
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="a", host="h", port=22, user="u", auth="key", secret="k")

    assert remove_ssh_host(d, id="ghost")["removed"] is False
    assert [h["id"] for h in list_ssh_hosts(d)] == ["a"]


def test_remove_never_unlinks_outside_personal_root(tmp_path: Path) -> None:
    """删除以 root 执行：id 里的路径穿越、绝对路径、keys/ 被换成外链，都不能删到本人目录外。"""
    d = tmp_path / "alice" / "home" / ".ssh"
    d.mkdir(parents=True)
    victim = tmp_path / "victim.txt"
    victim.write_text("keep", encoding="utf-8")

    remove_ssh_host(d, id="../../../../victim.txt")
    remove_ssh_host(d, id=str(victim))
    (d / "keys").symlink_to(tmp_path, target_is_directory=True)
    remove_ssh_host(d, id="victim.txt")

    assert victim.read_text(encoding="utf-8") == "keep"


def test_remove_still_clears_legacy_plain_named_secret(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    (d / "keys").mkdir()
    legacy = d / "keys" / "web-1"
    legacy.write_text("OLD", encoding="utf-8")
    remove_ssh_host(d, id="web-1")
    assert not legacy.exists()


def test_chinese_alias_is_allowed(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="业务机", host="10.0.0.1", port=22, user="deploy", auth="key", secret="KEY")
    hosts = list_ssh_hosts(d)
    assert hosts[0]["id"] == "业务机"
    secret_files = list((d / "keys").iterdir())
    assert len(secret_files) == 1
    assert secret_files[0].name.startswith("id-")
    assert secret_files[0].read_text(encoding="utf-8") == "KEY"


def test_validation(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    with pytest.raises(FsError):
        add_ssh_host(d, id="bad id!", host="h", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="h", port=22, user="u", auth="key", secret="")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="h", port=70000, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="h", port=22, user="u", auth="password", secret="")


def test_projects_default_to_empty(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="k")
    assert list_ssh_hosts(d)[0]["projects"] == []


def test_add_and_remove_project(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="k")

    add_ssh_project(d, host_id="web-1", directory="/srv/app", name="生产部署")
    assert list_ssh_hosts(d)[0]["projects"] == [{"dir": "/srv/app", "name": "生产部署"}]

    remove_ssh_project(d, host_id="web-1", directory="/srv/app")
    assert list_ssh_hosts(d)[0]["projects"] == []


def test_one_host_can_hold_several_projects(tmp_path: Path) -> None:
    """Ops machines routinely have unrelated directories worth opening."""
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="k")
    add_ssh_project(d, host_id="web-1", directory="/srv/app")
    add_ssh_project(d, host_id="web-1", directory="/etc/nginx")
    assert [p["dir"] for p in list_ssh_hosts(d)[0]["projects"]] == ["/srv/app", "/etc/nginx"]


def test_project_name_defaults_to_the_directory_basename(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="k")
    add_ssh_project(d, host_id="web-1", directory="/srv/app")
    assert list_ssh_hosts(d)[0]["projects"][0]["name"] == "app"


def test_legacy_full_path_name_is_shown_as_basename(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="k")
    add_ssh_project(d, host_id="web-1", directory="/home/dev/epm-platform", name="/home/dev/epm-platform")
    assert list_ssh_hosts(d)[0]["projects"][0]["name"] == "epm-platform"


def test_project_rejects_relative_dir_and_unknown_host(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_project(d, host_id="web-1", directory="srv/app")
    with pytest.raises(FsError):
        add_ssh_project(d, host_id="ghost", directory="/srv/app")


def test_duplicate_project_dir_is_rejected(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="k")
    add_ssh_project(d, host_id="web-1", directory="/srv/app")
    with pytest.raises(FsError):
        add_ssh_project(d, host_id="web-1", directory="/srv/app/")


def test_projects_survive_host_rename(tmp_path: Path) -> None:
    """Renaming the alias must not silently drop the user's projects."""
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="k")
    add_ssh_project(d, host_id="web-1", directory="/srv/app", name="生产部署")

    update_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="", new_id="web-2")

    hosts = list_ssh_hosts(d)
    assert hosts[0]["id"] == "web-2"
    assert hosts[0]["projects"] == [{"dir": "/srv/app", "name": "生产部署"}]
