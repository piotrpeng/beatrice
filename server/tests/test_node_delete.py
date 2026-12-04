"""删除节点：只删停用且无人归属、没有进行中迁移的节点，凭证一起删。"""

from __future__ import annotations

import pytest

from awb_cp.control_store import ConflictError, NotFoundError
from test_control_plane import sqlite_control_store


def test_delete_node_guards_and_removes_credentials() -> None:
    store = sqlite_control_store()
    node, credential = store.create_node(node_id="n1", name="N1", public_url="http://n1")
    other, _ = store.create_node(node_id="n2", name="N2", public_url="http://n2")

    store.update_node("n1", status="online")
    with pytest.raises(ConflictError):
        store.delete_node("n1")

    store.update_node("n1", status="disabled")
    user = store.create_user(username="u1", password="pw-123456")
    store.assign_user(user["id"], "n1")
    with pytest.raises(ConflictError):
        store.delete_node("n1")

    store.assign_user(user["id"], "n2")
    migration = store.create_migration(user["id"], "n1", "n2")
    with pytest.raises(ConflictError):
        store.delete_node("n1")

    store.update_migration(migration["id"], state="succeeded")
    store.delete_node("n1")
    assert store.get_node("n1") is None
    assert store.get_node(other["id"]) is not None
    assert not store.authenticate_node_credential("n1", credential)
    with pytest.raises(NotFoundError):
        store.delete_node("n1")
