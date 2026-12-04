"""投影文件落盘耐久性（性能优化 D1）。

审计定位：``node_ops.py`` 的 ``UserProjectionStore._flush_locked`` 整文件重写
无 fsync，节点断电/崩溃后投影文件可能半截，``_load`` 读不出返回 ``{}`` →
票校验 fail-closed，全员登录态失效直到下一次心跳补齐。

本文件锁定三条契约（按 mutation 验证写：对旧实现跑，标注红的断言必须红）：

1. **durable atomic writer**：temp → 文件 fsync → replace → 目录 fsync
   （目录 fsync 是 POSIX 契约，Windows 跳过该步）。逐步骤注入失败
   （temp 写、fsync、replace、目录 fsync），旧文件内容必须完整保留，
   且不残留临时文件。旧实现没有 fsync、失败也不清 temp —— fsync 断言与
   temp 残留断言对旧实现全红。
2. **崩溃残留**：启动时目录里有半截 temp（写入中途崩溃）→ 不读它兜底，
   清掉后照常加载正式文件；正式文件本身半截/不是对象 → 内存投影为空
   （fail-closed 不变）且 ``corrupt`` 标志置位 —— 旧实现没有该标志，红。
3. **损坏状态可检测、可恢复**：``corrupt`` 在下一次成功落盘后清除
   （完整心跳把投影补齐 → readiness 转回 healthy 的依据），文件不存在
   不算损坏（首次启动的常态）。

注入点对齐新实现的写法（os.open / os.fsync / os.replace）；旧实现走
``Path.write_text``（io.open）且从不 fsync，所以 fsync/os.open 类注入
对旧实现不生效、用例按预期变红 —— 这正是 mutation 验证的红灯。
"""

from __future__ import annotations

import errno
import json
import os
import pathlib
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from awb_common.node_ops import UserProjectionStore
from awb_common.store.types import Operator


def _oserror(number: int = errno.EIO, message: str = "injected failure"):
    """返回一个抛 OSError 的替身，用于逐步骤故障注入。"""

    def _raise(*args, **kwargs):
        raise OSError(number, message)

    return _raise


class _NodeStoreStub:
    """UserProjectionStore 用到的最小 Store 面：查人、建人、停人。

    投影挂账本身只在内存 + JSON 文件里，这里不需要真库；也不建目录 ——
    durable writer 的 mkdir 失败注入不能被桩里的 mkdir 抢先触发。
    """

    def __init__(self, operators_root: Path) -> None:
        self.operators_root = operators_root
        self.operators: dict[str, Operator] = {}

    def get_operator_by_name(self, name: str) -> Operator | None:
        return self.operators.get(name)

    def list_operators(self) -> list[Operator]:
        return list(self.operators.values())

    def create_operator(self, name: str, display_name: str | None = None, **options) -> Operator:
        operator = Operator(
            id=f"op_{name}",
            name=name,
            display_name=display_name or name,
            personal_root=str(self.operators_root / name),
            created_at="2026-09-20T00:00:00+00:00",
            unix_user=options.get("unix_user"),
            home_dir=options.get("home_dir"),
        )
        self.operators[name] = operator
        return operator

    def set_operator_active(self, operator_id: str, active: bool) -> Operator | None:
        for operator in self.operators.values():
            if operator.id == operator_id:
                operator.active = active
                return operator
        return None


def _projection(user_id: str, revision: int = 1) -> dict:
    return {
        "user_id": user_id,
        "username": user_id,
        "display_name": user_id,
        "kind": "human",
        "assignment_revision": revision,
        "session_epoch": 1,
    }


class ProjectionDurabilityTests(unittest.TestCase):
    def make_store(self, tmp: Path) -> tuple[UserProjectionStore, Path]:
        path = tmp / "user-projections.json"
        store = UserProjectionStore(_NodeStoreStub(tmp / "operators"), path)
        return store, path

    def temp_path(self, path: Path) -> Path:
        return path.with_suffix(".tmp")

    # ------------------------------------------------------------------
    # durable atomic writer：逐步骤故障注入，旧文件内容完整保留
    # ------------------------------------------------------------------

    def test_temp_write_failure_keeps_old_file_and_cleans_temp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            store.upsert(_projection("alice"))
            original = path.read_text(encoding="utf-8")

            with mock.patch("os.open", new=_oserror(errno.EACCES, "injected temp open failure")):
                with self.assertRaises(OSError):
                    store.upsert(_projection("bob", revision=2))

            self.assertEqual(path.read_text(encoding="utf-8"), original)
            self.assertFalse(self.temp_path(path).exists())
            self.assertFalse(store.corrupt)
            # 解除注入后同一实例恢复正常写入
            store.upsert(_projection("bob", revision=2))
            self.assertEqual(
                json.loads(path.read_text(encoding="utf-8"))["bob"]["revision"], 2
            )

    def test_file_fsync_failure_keeps_old_file_and_cleans_temp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            store.upsert(_projection("alice"))
            original = path.read_text(encoding="utf-8")

            with mock.patch("os.fsync", new=_oserror(errno.EIO, "injected file fsync failure")):
                with self.assertRaises(OSError):
                    store.upsert(_projection("bob", revision=2))

            self.assertEqual(path.read_text(encoding="utf-8"), original)
            self.assertFalse(self.temp_path(path).exists())
            self.assertFalse(store.corrupt)

    def test_replace_failure_keeps_old_file_and_cleans_temp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            store.upsert(_projection("alice"))
            original = path.read_text(encoding="utf-8")

            with mock.patch(
                "os.replace", new=_oserror(errno.EBUSY, "injected replace failure")
            ):
                with self.assertRaises(OSError):
                    store.upsert(_projection("bob", revision=2))

            self.assertEqual(path.read_text(encoding="utf-8"), original)
            # 旧实现失败后把半截 temp 留在原地，这里必须清掉
            self.assertFalse(self.temp_path(path).exists())
            self.assertFalse(store.corrupt)

    def test_mkdir_failure_keeps_old_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            store.upsert(_projection("alice"))
            original = path.read_text(encoding="utf-8")

            with mock.patch.object(
                pathlib.Path, "mkdir", new=_oserror(errno.EACCES, "injected mkdir failure")
            ):
                with self.assertRaises(OSError):
                    store.upsert(_projection("bob", revision=2))

            self.assertEqual(path.read_text(encoding="utf-8"), original)
            self.assertFalse(self.temp_path(path).exists())
            self.assertFalse(store.corrupt)

    @unittest.skipIf(os.name == "nt", "目录 fsync 是 POSIX 契约，Windows 本来就跳过该步")
    def test_directory_fsync_failure_keeps_file_atomic_and_cleans_temp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            store.upsert(_projection("alice"))

            real_fsync = os.fsync
            calls = {"count": 0}

            def flaky_fsync(fd):
                calls["count"] += 1
                if calls["count"] == 2:
                    # 第 1 次 fsync 是文件本体（replace 前必须成功），
                    # 第 2 次是 replace 之后的目录 fsync。
                    raise OSError(errno.EIO, "injected directory fsync failure")
                return real_fsync(fd)

            with mock.patch("os.fsync", new=flaky_fsync):
                with self.assertRaises(OSError):
                    store.upsert(_projection("bob", revision=2))

            # 目录 fsync 在 replace 之后：rename 已原子生效，文件必须是完整新内容
            # （绝不半截），不残留 temp。
            self.assertEqual(
                json.loads(path.read_text(encoding="utf-8"))["bob"]["revision"], 2
            )
            self.assertFalse(self.temp_path(path).exists())

    def test_writer_fsyncs_file_before_replace(self) -> None:
        """写路径必须先 fsync 文件再 replace；旧实现一个 fsync 都没有。"""
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)

            order: list[str] = []
            real_fsync = os.fsync
            real_replace = os.replace

            def counting_fsync(fd):
                order.append("fsync")
                return real_fsync(fd)

            def counting_replace(src, dst):
                order.append("replace")
                return real_replace(src, dst)

            with mock.patch("os.fsync", new=counting_fsync), mock.patch(
                "os.replace", new=counting_replace
            ):
                store.upsert(_projection("alice"))

            self.assertIn("fsync", order)
            self.assertLess(order.index("fsync"), order.index("replace"))

    def test_remove_failure_keeps_projection_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            store.upsert(_projection("alice"))
            store.upsert(_projection("bob"))
            original = path.read_text(encoding="utf-8")

            with mock.patch("os.fsync", new=_oserror(errno.EIO, "injected file fsync failure")):
                with self.assertRaises(OSError):
                    store.remove("alice")

            # 落盘失败：文件完整保留两个投影（内存里已摘掉是既有的
            # fail-closed 方向，靠下一次 reconcile 收敛，本用例只锁文件耐久性）。
            self.assertEqual(path.read_text(encoding="utf-8"), original)
            self.assertFalse(self.temp_path(path).exists())

    def test_lossy_usernames_get_distinct_unix_users(self) -> None:
        """清洗有损的用户名（纯中文、标点、大小写）建号时不能撞成同一个 Linux 用户。"""
        with tempfile.TemporaryDirectory() as tmp_name:
            store, _path = self.make_store(Path(tmp_name))
            users = {}
            for user_id, username in [
                ("u1", "张三"), ("u2", "李四"), ("u3", "zhang.san"), ("u4", "zhang_san"), ("u5", "Bob"), ("u6", "bob"),
            ]:
                op = store.upsert({**_projection(user_id), "username": username})
                users[username] = op.unix_user
            self.assertEqual(len(set(users.values())), 6, users)
            self.assertEqual(users["zhang_san"], "awb_zhang_san")
            self.assertTrue(users["张三"].startswith("awb_op_"))

    def test_flush_keeps_sorted_json_format(self) -> None:
        """落盘字节与旧实现逐字节一致（sort_keys、无行尾换行），外部对账不受影响。"""
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            store.upsert({**_projection("alice"), "assignment_revision": 2, "session_epoch": 3})
            store.upsert(_projection("bob"))

            expected = json.dumps(
                {
                    "alice": {"revision": 2, "epoch": 3},
                    "bob": {"revision": 1, "epoch": 1},
                },
                sort_keys=True,
            )
            self.assertEqual(path.read_text(encoding="utf-8"), expected)

    # ------------------------------------------------------------------
    # 崩溃残留：temp 半截数据绝不进内存
    # ------------------------------------------------------------------

    def test_startup_clears_stale_temp_without_reading_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            store.upsert(_projection("alice"))

            stale = self.temp_path(path)
            stale.write_text('{"bob": {"revi', encoding="utf-8")  # 写入中途崩溃的残留

            reloaded, _ = self.make_store(tmp)
            self.assertEqual(reloaded.user_ids(), {"alice"})  # 不读 temp 半截数据
            self.assertFalse(reloaded.corrupt)
            self.assertFalse(stale.exists())  # 启动即清残留

    # ------------------------------------------------------------------
    # 损坏状态：可检测（readiness 用）、fail-closed、成功落盘后恢复
    # ------------------------------------------------------------------

    def test_torn_projection_file_marks_corrupt_and_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            path = tmp / "user-projections.json"
            path.write_text('{"alice": {"revi', encoding="utf-8")  # 半截 JSON

            store, _ = self.make_store(tmp)
            self.assertEqual(store.user_ids(), set())  # fail-closed（旧实现同）
            self.assertIsNone(store.revision("alice"))
            self.assertTrue(store.corrupt)  # 旧实现恒 False → 红
            self.assertIsNone(store.epoch("alice"))

            # 完整心跳补齐：成功落盘后转回 healthy，重开实例能读到
            store.upsert(_projection("alice"))
            self.assertFalse(store.corrupt)
            reloaded, _ = self.make_store(tmp)
            self.assertEqual(reloaded.revision("alice"), 1)
            self.assertEqual(reloaded.epoch("alice"), 1)

    def test_non_dict_projection_file_marks_corrupt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            path = tmp / "user-projections.json"
            path.write_text("[]", encoding="utf-8")

            store, _ = self.make_store(tmp)
            self.assertEqual(store.user_ids(), set())
            self.assertTrue(store.corrupt)  # 旧实现恒 False → 红

    def test_mangled_entry_marks_corrupt_instead_of_crashing(self) -> None:
        """单个条目坏掉按整文件损坏处理：fail-closed，不在启动路径上崩。"""
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            path = tmp / "user-projections.json"
            path.write_text('{"alice": "not-a-number"}', encoding="utf-8")

            store, _ = self.make_store(tmp)
            self.assertEqual(store.user_ids(), set())
            self.assertTrue(store.corrupt)

    def test_missing_projection_file_is_not_corrupt(self) -> None:
        """文件不存在是首次启动的常态，不算损坏、不标 unhealthy。"""
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store, path = self.make_store(tmp)
            self.assertEqual(store.user_ids(), set())
            self.assertFalse(store.corrupt)
            self.assertFalse(path.exists())


if __name__ == "__main__":
    unittest.main()
