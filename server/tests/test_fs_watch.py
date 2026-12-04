import asyncio
import tempfile
import unittest
from pathlib import Path
from typing import Any

from watchfiles import Change

from awb_node.workspace.fs_watch import WorkspaceWatchFilter, WorkspaceWatchHost, _event_frames, _relative_event


class FakeWebSocket:
    def __init__(self) -> None:
        self.accepted = False
        self.frames: list[dict[str, Any]] = []
        self.closed: int | None = None
        self._disconnect = asyncio.Event()
        self.ready = asyncio.Event()
        self.changes = asyncio.Event()

    async def accept(self) -> None:
        self.accepted = True

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.frames.append(payload)
        if payload.get("type") == "ready":
            self.ready.set()
        if payload.get("type") == "events":
            self.changes.set()

    async def receive(self) -> dict[str, Any]:
        await self._disconnect.wait()
        return {"type": "websocket.disconnect"}

    async def close(self, code: int = 1000) -> None:
        self.closed = code
        self._disconnect.set()


class FsWatchTest(unittest.IsolatedAsyncioTestCase):
    def test_maps_changes_to_workspace_relative_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            target = root / "src" / "app.ts"
            self.assertEqual(
                _relative_event(root, Change.added, str(target)),
                {"type": "add", "relPath": "src/app.ts"},
            )
            self.assertEqual(
                _relative_event(root, Change.modified, str(target)),
                {"type": "change", "relPath": "src/app.ts"},
            )
            self.assertEqual(
                _relative_event(root, Change.deleted, str(target)),
                {"type": "unlink", "relPath": "src/app.ts"},
            )
            self.assertIsNone(_relative_event(root, Change.added, str(root.parent / "outside.ts")))

    def test_filter_preserves_dotfiles_and_ignores_generated_content(self) -> None:
        visible = WorkspaceWatchFilter(hide_meta_files=True)
        self.assertTrue(visible(Change.added, "/workspace/.env"))
        self.assertTrue(visible(Change.added, "/workspace/.github/workflows/ci.yml"))
        self.assertFalse(visible(Change.added, "/workspace/node_modules/pkg/index.js"))
        self.assertFalse(visible(Change.added, "/workspace/src/Foo.cs.meta"))
        self.assertFalse(visible(Change.added, "/workspace/file.xdt-tmp"))
        self.assertFalse(visible(Change.added, "/workspace/.DS_Store"))

        include_meta = WorkspaceWatchFilter(hide_meta_files=False)
        self.assertTrue(include_meta(Change.added, "/workspace/src/Foo.cs.meta"))

    def test_git_metadata_notifications_do_not_expose_metadata_paths(self) -> None:
        git_dir = Path("/workspace/.git")
        watch_filter = WorkspaceWatchFilter(git_dirs=(git_dir,))
        self.assertTrue(watch_filter(Change.modified, str(git_dir / "index")))
        self.assertTrue(watch_filter(Change.modified, str(git_dir / "refs/heads/main")))
        self.assertFalse(watch_filter(Change.modified, str(git_dir / "objects/new")))
        events = list(_event_frames(git_dir.parent, {
            (Change.modified, str(git_dir / "index")),
            (Change.modified, str(git_dir / "refs/heads/main")),
        }))
        self.assertEqual(events, [[{"type": "git-status", "relPath": ""}]])

    def test_watch_keeps_directory_link_path_and_rejects_external_targets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            workspace = root / "workspace"
            workspace.mkdir()
            target = workspace / "target"
            target.mkdir()
            outside = root / "outside"
            outside.mkdir()
            alias = workspace / "alias"
            alias.symlink_to(target, target_is_directory=True)
            self.assertEqual(
                _relative_event(workspace, Change.added, str(alias)),
                {"type": "add", "relPath": "alias"},
            )
            alias.unlink()
            alias.symlink_to(outside, target_is_directory=True)
            self.assertIsNone(_relative_event(workspace, Change.added, str(alias)))

    async def test_bridge_sends_ready_then_batched_relative_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            release = asyncio.Event()

            async def fake_watch(*_args: Any, **_kwargs: Any):
                await release.wait()
                yield {
                    (Change.modified, str(root / "src" / "app.ts")),
                    (Change.added, str(root / "README.md")),
                    (Change.added, str(root.parent / "outside.ts")),
                }

            websocket = FakeWebSocket()
            host = WorkspaceWatchHost(watch_factory=fake_watch)
            task = asyncio.create_task(
                host.bridge_websocket(websocket, operator_id="op-1", root=root)
            )
            await asyncio.wait_for(websocket.ready.wait(), timeout=2)
            self.assertTrue(websocket.accepted)
            self.assertEqual(websocket.frames[0], {"type": "ready", "protocol": 1})

            release.set()
            await asyncio.wait_for(websocket.changes.wait(), timeout=2)
            self.assertEqual(
                websocket.frames[1],
                {
                    "type": "events",
                    "events": [
                        {"type": "add", "relPath": "README.md"},
                        {"type": "change", "relPath": "src/app.ts"},
                    ],
                },
            )
            await websocket.close()
            await task

    async def test_operator_limit_returns_structured_close(self) -> None:
        async def idle_watch(*_args: Any, **kwargs: Any):
            stop_event = kwargs["stop_event"]
            await stop_event.wait()
            if False:
                yield set()

        host = WorkspaceWatchHost(max_per_operator=1, watch_factory=idle_watch)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            first = FakeWebSocket()
            first_task = asyncio.create_task(
                host.bridge_websocket(first, operator_id="op-1", root=root)
            )
            await asyncio.sleep(0)
            second = FakeWebSocket()
            await host.bridge_websocket(second, operator_id="op-1", root=root)
            self.assertEqual(second.closed, 4429)
            self.assertEqual(second.frames[0]["code"], "fs_watch_limit")
            await first.close()
            await first_task


if __name__ == "__main__":
    unittest.main()
