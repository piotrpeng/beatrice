"""节点自持凭证：生成、持久化、优先级。

这份凭证等价于这台节点的身份（同 SSH host key 的地位），所以三件事都要钉住：
首次启动生成、重启后复用同一枚、env 设了就完全以 env 为准。复用那一件事最要紧
——生成一枚新的就等于把节点变成另一台，管理端要重新批准，而失败表现是「节点好好
地跑着，管理端却说它不在线」。
"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from awb_node.node_credential import (
    credential_path,
    load_or_create_credential,
    read_credential,
    resolve_credential,
)


class NodeCredentialTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_first_call_creates_and_second_call_reuses(self) -> None:
        first = load_or_create_credential(self.data_dir)
        self.assertTrue(first)
        self.assertTrue(first.startswith("ncred_"))
        self.assertEqual(read_credential(self.data_dir), first)

        # 重启节点 = 再调一次。必须拿回同一枚，否则管理端的批准会被当成「换了凭证」。
        self.assertEqual(load_or_create_credential(self.data_dir), first)

    def test_credential_file_is_owner_only(self) -> None:
        """operator 用户能读到的凭证等于节点身份泄露。"""
        load_or_create_credential(self.data_dir)
        if os.name != "posix":  # pragma: no cover - Windows 本机没有 POSIX 权限位
            self.skipTest("POSIX-only assertion")
        mode = credential_path(self.data_dir).stat().st_mode & 0o777
        self.assertEqual(mode, 0o600)

    def test_env_credential_wins_over_file(self) -> None:
        """env 是唯一能盖掉本地文件的开关，老部署靠它照旧可用。"""
        load_or_create_credential(self.data_dir)
        settings = SimpleNamespace(node_credential="from-env", data_dir=self.data_dir)
        self.assertEqual(resolve_credential(settings), "from-env")
        # 覆盖时不该拿 env 的值去改写本地那份。
        self.assertNotEqual(read_credential(self.data_dir), "from-env")

    def test_env_credential_alone_does_not_create_a_file(self) -> None:
        settings = SimpleNamespace(node_credential="from-env", data_dir=self.data_dir)
        resolve_credential(settings)
        self.assertFalse(credential_path(self.data_dir).exists())

    def test_read_only_resolution_never_creates(self) -> None:
        """鉴权与命令行自查走 create=False：读一次不该凭空造出一枚凭证。"""
        settings = SimpleNamespace(node_credential=None, data_dir=self.data_dir)
        self.assertEqual(resolve_credential(settings, create=False), "")
        self.assertFalse(credential_path(self.data_dir).exists())

    def test_read_only_resolution_returns_existing(self) -> None:
        created = load_or_create_credential(self.data_dir)
        settings = SimpleNamespace(node_credential=None, data_dir=self.data_dir)
        self.assertEqual(resolve_credential(settings, create=False), created)

    def test_unwritable_data_dir_still_yields_a_credential(self) -> None:
        """写不进盘也得能起来报到；代价只是重启后要重新批准一次。"""
        missing_parent = self.data_dir / "nope"
        # 用一个普通文件当父目录，mkdir 必然失败。
        missing_parent.write_text("not a directory", encoding="utf-8")
        credential = load_or_create_credential(missing_parent / "sub")
        self.assertTrue(credential.startswith("ncred_"))

    def test_corrupt_or_missing_file_is_regenerated(self) -> None:
        path = credential_path(self.data_dir)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("   \n", encoding="utf-8")
        credential = load_or_create_credential(self.data_dir)
        self.assertTrue(credential.startswith("ncred_"))

    def test_unwritable_data_dir_reuses_same_ephemeral_credential(self) -> None:
        """写不进盘时现造的临时凭证也得能复用，否则鉴权比对永远对不上。"""
        missing_parent = self.data_dir / "nope2"
        missing_parent.write_text("not a directory", encoding="utf-8")
        sub = missing_parent / "sub"

        first = load_or_create_credential(sub)
        second = load_or_create_credential(sub)
        self.assertEqual(first, second)

        # create=False（鉴权、命令行自查走这条）也必须拿到同一枚，而不是空串。
        settings = SimpleNamespace(node_credential=None, data_dir=sub)
        self.assertEqual(resolve_credential(settings, create=False), first)
