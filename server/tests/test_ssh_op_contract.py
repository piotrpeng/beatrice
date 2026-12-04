"""跨语言契约：Server 发出的 helper op 名，helper 必须认得。

helper 的操作名是字符串，散在三处，任何一处拼错都不会让单测变红：

* ``rpc.py`` 的 ``_ssh_fs(ctx, "fs_xxx", …)`` —— Server 实际发出去的名字
* ``tools/sshhelper.py`` 的 ``OP_TIMEOUT_SEC`` —— 单次预算表的键
* ``maker-kwork-ssh`` 的 ``DaemonOp`` —— helper 真正分发的联合类型

daemon 收到不认识的名字只会回 ``unknown op``，而那条路径只有真起 helper 才走得到，
单测全覆盖也发现不了。所以这里直接把三份名单对起来：前两处必须是第三处的子集。

两份源码都要能读到；client 没检出时跳过（Server 可以独立检出）。
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SERVER_DIR.parent
RPC_PY = SERVER_DIR / "execution-node" / "awb_node" / "rpc.py"
SSHHELPER_PY = SERVER_DIR / "execution-node" / "awb_node" / "tools" / "sshhelper.py"
PROTOCOL_TS = (
    REPO_ROOT / "client" / "packages" / "maker-kwork-ssh" / "src" / "daemon" / "protocol.ts"
)


def daemon_ops() -> set[str]:
    """The op names the helper's daemon can dispatch."""
    source = PROTOCOL_TS.read_text(encoding="utf-8")
    # The union runs from its declaration to the next top-level declaration; the
    # doc comments in between contain `;` and `,`, so neither can delimit it.
    union = source.split("export type DaemonOp =", 1)[1].split("export interface DaemonRequest", 1)[0]
    return set(re.findall(r"'([a-z_]+)'", union))


def forwarded_ops() -> set[str]:
    """Op names the Server forwards to the helper."""
    source = RPC_PY.read_text(encoding="utf-8")
    # `self._ssh_fs(ctx, "fs_list", …)` and the bare `self._ssh_call(ctx, "exec", …)`.
    return set(re.findall(r'_(?:ssh_fs|ssh_call)\(\s*ctx,\s*"([a-z_]+)"', source))


def budgeted_ops() -> set[str]:
    """Keys of the node-side per-op budget table."""
    source = SSHHELPER_PY.read_text(encoding="utf-8")
    table = source.split("OP_TIMEOUT_SEC: dict[str, float] = {", 1)[1].split("}", 1)[0]
    return set(re.findall(r'"([a-z_]+)":', table))


@unittest.skipUnless(
    RPC_PY.is_file() and SSHHELPER_PY.is_file() and PROTOCOL_TS.is_file(),
    "server + client trees both required",
)
class HelperOpContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.ops = daemon_ops()
        self.assertTrue(self.ops, "failed to parse the helper op union")

    def test_every_forwarded_op_is_dispatchable(self) -> None:
        unknown = sorted(forwarded_ops() - self.ops)
        self.assertEqual(unknown, [], f"Server forwards ops the helper cannot dispatch: {unknown}")

    def test_every_budgeted_op_is_dispatchable(self) -> None:
        """A budget on an op nobody can dispatch is a silent typo, not a config."""
        unknown = sorted(budgeted_ops() - self.ops)
        self.assertEqual(unknown, [], f"budget table names unknown ops: {unknown}")

    def test_the_new_structure_ops_exist_on_both_sides(self) -> None:
        for op in ("fs_rename", "fs_delete", "fs_mkdir", "fs_write"):
            self.assertIn(op, self.ops, f"{op} missing from the helper's DaemonOp")
            self.assertIn(op, forwarded_ops(), f"{op} never forwarded by the Server")

    def test_rename_and_delete_are_gated_client_sides_too(self) -> None:
        """Both are `_require_ssh_upload`; dropping one gate is invisible otherwise."""
        source = RPC_PY.read_text(encoding="utf-8")
        for method in ("ssh_fs_rename", "ssh_fs_delete", "ssh_fs_mkdir", "ssh_fs_write_chunk"):
            body = source.split(f"def {method}(", 1)[1].split("def ", 1)[0]
            self.assertIn(
                "_require_ssh_upload()",
                body,
                f"{method} lost its admin-switch gate",
            )


if __name__ == "__main__":
    unittest.main()
