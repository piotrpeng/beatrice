"""跨用例共享的进程级状态清理，以及「本机跑不了」的统一定界。

这里放两类东西，都是**所有用例共有**的问题，不是某个文件的私事：

1. 模块级缓存的清理（``_reset_secret_filter_cache``，见其 docstring）。
2. Windows 上跑不了的那部分：``os.chown`` 根本不存在，就地补上让它**真跑断言**。
3. 假的 daemon unix socket（``fake_daemon``），``daemon_probe`` 与两个引擎的
   ``ensure_daemon`` 共用。
4. 真 MySQL 从哪来：本机 127.0.0.1 没有就借远程测试机那台，每个 checkout 用自己的
   ``awb_test_<目录名>`` 库，并行会话互不清表；两处都连不上才跳过。
"""

import os
import re
import secrets
import socket
import threading
from pathlib import Path

import pytest

#: 数据库服务器的 lab MySQL（见 docs/guides/开发手册-远程测试机.md）。开发工作区没有
#: MySQL，借它跑连库用例；测试机容器里 ``AWB_MYSQL_HOST`` 已设，不走这条。
_LAB_MYSQL_HOST = "192.0.2.224"
_MYSQL_OK = False
_owned_mysql_database = None


def _reachable(host: str, port: int, timeout: float = 1.0) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _configure_mysql() -> bool:
    """定下 ``AWB_MYSQL_HOST`` 与 ``AWB_MYSQL_TEST_DATABASE``，建好测试库；返回能否连库。"""
    global _owned_mysql_database
    port = int(os.environ.get("AWB_MYSQL_PORT", "3306"))
    if "AWB_MYSQL_HOST" not in os.environ and not _reachable("127.0.0.1", port):
        if not _reachable(_LAB_MYSQL_HOST, port):
            return False
        os.environ["AWB_MYSQL_HOST"] = _LAB_MYSQL_HOST
    if not _reachable(os.environ.get("AWB_MYSQL_HOST", "127.0.0.1"), port):
        return False
    generated = "AWB_MYSQL_TEST_DATABASE" not in os.environ
    if generated:
        slug = re.sub(r"[^a-z0-9]+", "_", Path(__file__).resolve().parents[2].name.lower())
        os.environ["AWB_MYSQL_TEST_DATABASE"] = f"awb_test_{slug[:35]}_run_{secrets.token_hex(6)}"
    from test_mysql_util import ensure_test_database

    database = ensure_test_database(exclusive=generated)
    if generated:
        _owned_mysql_database = database
    return True


def pytest_sessionstart(session):
    global _MYSQL_OK
    if not session.config.getoption("collectonly"):
        _MYSQL_OK = _configure_mysql()


@pytest.hookimpl(trylast=True)
def pytest_sessionfinish(session, exitstatus):
    global _owned_mysql_database
    database = _owned_mysql_database
    if database is None:
        return
    from test_mysql_util import drop_ephemeral_test_database

    try:
        drop_ephemeral_test_database(database)
    except Exception as error:
        reporter = session.config.pluginmanager.get_plugin("terminalreporter")
        if reporter:
            reporter.write_line(f"删除本轮 MySQL 测试库 {database.database} 失败：{error}", red=True)
        if exitstatus == pytest.ExitCode.OK:
            session.exitstatus = pytest.ExitCode.TESTS_FAILED
    finally:
        _owned_mysql_database = None
        if os.environ.get("AWB_MYSQL_TEST_DATABASE") == database.database:
            os.environ.pop("AWB_MYSQL_TEST_DATABASE")


@pytest.fixture(autouse=True)
def _dispose_test_mysql_engines(monkeypatch):
    """Each test owns its engines and releases their pooled connections at teardown."""
    from awb_common import db

    create_engine = db.create_engine
    engines = []

    def create_test_engine(*args, **kwargs):
        engine = create_engine(*args, **kwargs)
        engines.append(engine)
        return engine

    monkeypatch.setattr(db, "create_engine", create_test_engine)
    try:
        yield
    finally:
        for engine in reversed(engines):
            engine.dispose()


@pytest.fixture(autouse=True)
def _reset_secret_filter_cache():
    """每个用例前后各清一次 collect_secret_values 的模块级缓存。"""
    try:
        from awb_node import secret_filter
    except Exception:  # noqa: BLE001 - 不是所有测试环境都装得上 awb_node
        yield
        return
    secret_filter._cached = None
    yield
    secret_filter._cached = None


@pytest.fixture(autouse=True)
def object_store(monkeypatch):
    """每个用例一个内存对象存储：``objectstore.connect`` 返回它，也是进程默认连接。

    要验 ``connect`` 自身的用例（test_objectstore）自己 ``monkeypatch`` 回真函数。
    设了 ``AWB_TEST_S3_ENDPOINT``（形如 ``http://127.0.0.1:5555``，S3 协议服务，凭据 testing / testing-secret）
    就改用真服务，用来在真协议下复核这些用例；每个用例用完清空桶。
    """
    import os

    from awb_common import objectstore
    from fake_objectstore import FakeObjectStore, LiveStore

    endpoint = os.environ.get("AWB_TEST_S3_ENDPOINT")
    if endpoint:
        from awb_common.config import Settings

        real = objectstore.connect(
            Settings(
                object_store_endpoint=endpoint, object_store_access_key="testing",
                object_store_secret_key="testing-secret", object_store_bucket="kwork-tests",
                object_store_secure=False,
            )
        )
        store = LiveStore(real)
        store.wipe()
    else:
        store = FakeObjectStore()
    monkeypatch.setattr(objectstore, "connect", lambda settings: store)
    objectstore.set_default(store)
    yield store
    objectstore.set_default(None)
    if endpoint:
        store.wipe()


@pytest.fixture(autouse=True)
def _team_background_inline(monkeypatch):
    """删空间后清理数字员工的后台线程改成同步跑：断言不用等，用例结束后也不会有线程还在碰库。"""
    from awb_cp.team import employees

    monkeypatch.setattr(employees, "in_background", lambda fn, *args: fn(*args))


@pytest.fixture(autouse=True)
def _repair_marker_owned_by_test_user(monkeypatch):
    """修复标记要求 root 属主；开发工作区不是 root，chown 到 0 直接 EPERM。
    换成当前身份后属主、权限位校验照样真跑。"""
    if os.name == "posix" and os.geteuid() != 0:
        from awb_common.admin import admin_service

        monkeypatch.setattr(admin_service, "REPAIR_MARKER_OWNER", (os.geteuid(), os.getegid()))


@pytest.fixture(autouse=True)
def _windows_has_no_chown(monkeypatch):
    """Windows 的 ``os`` 模块**没有** ``chown``：``os.chown(...)`` 抛的是
    ``AttributeError``，不是 ``OSError``——产品代码里 ``except OSError`` 兜不住，
    一个 setUp 就能带走整个类（``test_engine_auth`` 的 Codex 模式用例就是这么红的）。

    补一个 no-op 让用例在本机**真跑断言**，而不是整片跳过：这些用例验的是认证模式
    的存取，跟属主无关。Linux 上什么都不做（真有 ``os.chown``）。

    不用 ``patch(..., create=True)`` 逐文件写：那是同一件事抄十几遍，漏一个就再红一片。
    """
    if os.name != "nt":
        yield
        return
    from unittest.mock import patch

    with patch("os.chown", lambda *a, **k: None, create=True):
        yield


@pytest.fixture
def fake_daemon():
    """在给定路径上起一个 unix socket 监听者，按 ``reply`` 决定怎么应答：

    - ``reply=None``：接进来立刻关掉、一个字节都不回——就是被 SIGKILL、还没退干净
      的 daemon：内核照样完成 connect，握手却只等到 EOF（lab 上 codex 回的
      ``did not receive a valid HTTP response``）。
    - ``reply=b"..."``：读到对端发来的第一块数据后回 ``reply``，收到的数据记在
      ``received`` 里供断言。
    """
    started: list[tuple[socket.socket, threading.Thread]] = []

    def start(path: Path, reply: bytes | None) -> list[bytes]:
        path.parent.mkdir(parents=True, exist_ok=True)
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(str(path))
        server.listen(8)
        received: list[bytes] = []

        def serve() -> None:
            while True:
                try:
                    conn, _ = server.accept()
                except OSError:
                    return
                with conn:
                    if reply is None:
                        continue
                    conn.settimeout(2.0)
                    try:
                        received.append(conn.recv(4096))
                        conn.sendall(reply)
                    except OSError:
                        pass

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        started.append((server, thread))
        return received

    yield start
    for server, thread in started:
        try:
            server.shutdown(socket.SHUT_RDWR)  # 唤醒阻塞在 accept 上的线程
        except OSError:
            pass
        server.close()
        thread.join(timeout=2.0)


#: 真 MySQL 依赖：这些模块 import 了 ``test_mysql_util`` 的构造器，用例体一律要
#: 连库。连不上时不拦的话每个用例在 ``wait_mysql`` 里干等 90 秒——整轮就是这样
#: 从十几秒拖成十几分钟的。
_MYSQL_MODULE_MARKERS = ("store_for_test", "wait_mysql", "mysql_from_env", "settings_for_test")


def pytest_collection_modifyitems(config, items):
    """MySQL 连不上就把依赖它的用例标 skip。

    判据是「模块里有没有 import 那几个构造器」，不是硬编码文件名：新写的连库用例
    自动被覆盖，不必回来改这里。
    """
    if _MYSQL_OK:
        return
    skip = pytest.mark.skip(reason="需要 MySQL（本机和远程测试机的 MySQL 都连不上）")
    for item in items:
        module = getattr(item, "module", None)
        if module is None:
            continue
        if any(name in vars(module) for name in _MYSQL_MODULE_MARKERS):
            item.add_marker(skip)
