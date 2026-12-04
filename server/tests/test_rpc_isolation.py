"""SSH and known-slow RPCs must not be able to starve the default thread pool.

``_dispatch_rpc`` routes ``ssh_*`` methods and ``SLOW_RPC_METHODS`` to their
own bounded executors; everything else stays on the default thread pool. These tests drive the seam
directly with a fake router and no MySQL / SSH dependency.
"""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from awb_node.app import SLOW_RPC_METHODS, _dispatch_rpc, _is_ssh_rpc_method
from awb_node.rpc import RpcRouter


def test_ssh_method_prefix_predicate() -> None:
    assert _is_ssh_rpc_method("ssh_fs_tree") is True
    assert _is_ssh_rpc_method("ssh_host_list") is True
    assert _is_ssh_rpc_method("ssh_target_get") is True
    assert _is_ssh_rpc_method("fs_list") is False
    assert _is_ssh_rpc_method("workspace_exec") is False


def test_slow_methods_are_registered_rpc_methods() -> None:
    """A typo in the list would silently leave that method on the default pool."""
    router = RpcRouter(object(), settings=object())
    assert SLOW_RPC_METHODS <= set(router._methods)


@pytest.mark.parametrize(
    ("blocked_method", "pool"),
    [("ssh_fs_tree", "ssh_executor"), ("model_oneshot", "slow_executor"), ("git_exec", "slow_executor")],
)
def test_blocked_isolated_calls_do_not_stall_default_rpc(blocked_method: str, pool: str) -> None:
    """Saturate an isolated executor, then prove a normal RPC still resolves."""
    release = threading.Event()
    blocked_started = threading.Event()
    blocked_threads: list[str] = []

    class FakeRouter:
        def dispatch(self, ctx: object, method: str, params: object) -> object:
            if method == blocked_method:
                blocked_threads.append(threading.current_thread().name)
                blocked_started.set()
                # Block until the test releases it, standing in for a slow
                # remote op whose per-op budget has not expired yet.
                release.wait(timeout=30)
                return {"method": method}
            return {"method": method, "marker": "default"}

    async def scenario() -> dict[str, object]:
        executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="isolated")
        spare = ThreadPoolExecutor(max_workers=1)
        pools = {"ssh_executor": spare, "slow_executor": spare, pool: executor}
        try:
            blocked_calls = [
                asyncio.create_task(
                    _dispatch_rpc(
                        FakeRouter(), object(), blocked_method, {}, **pools
                    )
                )
                for _ in range(2)
            ]
            # Wait until the executor is definitely occupied by the blocked call.
            for _ in range(200):
                if blocked_started.is_set():
                    break
                await asyncio.sleep(0.01)
            assert blocked_started.is_set(), "blocked call never reached the executor"

            started = time.monotonic()
            default_rpc = await asyncio.wait_for(
                _dispatch_rpc(FakeRouter(), object(), "worktree_detect", {}, **pools),
                timeout=3.0,
            )
            elapsed = time.monotonic() - started
            assert default_rpc == {"method": "worktree_detect", "marker": "default"}
            # The isolated worker is still blocked; a default RPC must not
            # queue behind it.
            assert not release.is_set()
            assert elapsed < 1.0, f"default RPC stalled {elapsed:.2f}s behind {blocked_method}"

            release.set()
            done = await asyncio.gather(*blocked_calls)
            assert done == [{"method": blocked_method}, {"method": blocked_method}]
            assert all(name.startswith("isolated") for name in blocked_threads), blocked_threads
            return {"elapsed": elapsed}
        finally:
            release.set()
            executor.shutdown(wait=True, cancel_futures=True)
            spare.shutdown(wait=True, cancel_futures=True)

    result = asyncio.run(scenario())
    assert result["elapsed"] < 1.0
