"""F-10：只经 HTTP / WS 验节点密集文件通知与并发响应，不调用付费 agent。"""

from __future__ import annotations

import io
import json
import threading
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from typing import Iterator
from urllib.parse import urlencode

import pytest
from websockets.sync.client import connect

from lab import Node, acc_name

FILE_COUNT = 768
MAX_EVENTS_PER_FRAME = 512
REQUEST_TIMEOUT = 5.0
WATCH_TIMEOUT = 45.0


@contextmanager
def _owned_workspace(me: Node) -> Iterator[str]:
    """不用公共 workspace fixture：本用例的清理失败必须报错。"""
    name = acc_name("node-performance")
    me.must("workspace_create", {"name": name}, timeout=REQUEST_TIMEOUT)
    try:
        yield name
    finally:
        me.must(
            "workspace_delete",
            {"name": name, "confirm_name": name},
            timeout=15,
        )


def _upload_zip(me: Node, workspace: str, path: str, names: list[str]) -> None:
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w", compression=zipfile.ZIP_STORED) as archive:
        for name in names:
            archive.writestr(name, f"{name}\n".encode())
    query = urlencode({"workspace": workspace, "path": path})
    response = me.post(
        f"/fs/upload?{query}",
        data=packed.getvalue(),
        headers={"Content-Type": "application/zip"},
        timeout=15,
    )
    assert response.ok, f"上传 zip 失败: {response.status} {response.body!r:.400}"


def _probe_responsiveness(
    me: Node,
    stop: threading.Event,
    started: threading.Event,
    samples: list[tuple[float, float]],
) -> None:
    """线程里的失败由 Future.result 传播，绝不吞掉响应错误或超时。"""
    deadline = time.monotonic() + WATCH_TIMEOUT
    started.set()
    while not stop.is_set() and time.monotonic() < deadline:
        begin = time.monotonic()
        ready = me.get("/ready", timeout=REQUEST_TIMEOUT)
        ready_elapsed = time.monotonic() - begin
        assert ready.status == 200, f"密集通知期间 /ready 返回 {ready.status}"
        assert ready_elapsed < REQUEST_TIMEOUT, f"/ready 耗时 {ready_elapsed:.2f}s"
        rpc_begin = time.monotonic()
        me.must("whoami", timeout=REQUEST_TIMEOUT)
        end = time.monotonic()
        assert end - rpc_begin < REQUEST_TIMEOUT, f"whoami 耗时 {end - rpc_begin:.2f}s"
        samples.append((begin, end))
        stop.wait(0.05)


@pytest.mark.case("F-10")
def test_dense_filewatch_delivers_all_files_and_keeps_node_responsive(me: Node) -> None:
    """[引擎中立][A]：两引擎共用节点文件 API；SSH 靶机 watcher 是另一条链路。"""
    with _owned_workspace(me) as workspace:
        watched = acc_name("watched")
        archive_path = f"{acc_name('burst')}.zip"
        names = [f"acc-file-{index:04d}.txt" for index in range(FILE_COUNT)]
        expected = set(names)
        me.must("fs_mkdir", {"workspace": workspace, "path": watched}, timeout=REQUEST_TIMEOUT)
        _upload_zip(me, workspace, archive_path, names)
        url = me.ws_url("/fs/watch?" + urlencode({"workspace": workspace, "path": watched}))
        with connect(
            url,
            additional_headers={"Authorization": f"Bearer {me.token}"},
            open_timeout=REQUEST_TIMEOUT,
            close_timeout=REQUEST_TIMEOUT,
            max_size=1024 * 1024,
            max_queue=16,
        ) as socket:
            ready = json.loads(socket.recv(timeout=REQUEST_TIMEOUT))
            assert ready.get("type") == "ready", f"watch 未就绪: {ready!r:.400}"
            seen: set[str] = set()
            frame_count = 0
            samples: list[tuple[float, float]] = []
            stop = threading.Event()
            started = threading.Event()
            with ThreadPoolExecutor(max_workers=2, thread_name_prefix="acc-filewatch") as pool:
                probe = pool.submit(_probe_responsiveness, me, stop, started, samples)
                extraction = None
                try:
                    assert started.wait(REQUEST_TIMEOUT), "并发响应探测未启动"
                    mutation_start = time.monotonic()
                    deadline = mutation_start + WATCH_TIMEOUT
                    extraction = pool.submit(
                        me.must,
                        "fs_extract_archive",
                        {
                            "workspace": workspace,
                            "path": archive_path,
                            "dest_prefix": watched,
                            "delete_archive": True,
                        },
                        WATCH_TIMEOUT,
                    )
                    while seen != expected:
                        remaining = deadline - time.monotonic()
                        assert remaining > 0, (
                            f"{WATCH_TIMEOUT:.0f}s 内未收齐新增通知: {len(seen)}/{FILE_COUNT}; "
                            f"缺失 {sorted(expected - seen)[:12]}"
                        )
                        # 每秒也检查生产和探测线程，HTTP 失败不拖到 WS 总超时。
                        if probe.done():
                            probe.result()
                        if extraction.done():
                            extraction.result()
                        try:
                            message = json.loads(socket.recv(timeout=min(1.0, remaining)))
                        except TimeoutError:
                            continue
                        assert message.get("type") == "events", f"异常 watch 帧: {message!r:.400}"
                        events = message.get("events")
                        assert isinstance(events, list) and 0 < len(events) <= MAX_EVENTS_PER_FRAME, (
                            f"事件帧未保持 1..{MAX_EVENTS_PER_FRAME} 条: {message!r:.400}"
                        )
                        frame_count += 1
                        for event in events:
                            path = event.get("relPath")
                            if path in expected:
                                assert event.get("type") in {"add", "change"}, f"文件被意外删除: {event}"
                                if event.get("type") == "add":
                                    seen.add(path)
                    last_event_at = time.monotonic()
                    extraction.result(timeout=max(0.001, deadline - last_event_at))
                finally:
                    stop.set()
                    try:
                        if extraction is not None:
                            extraction.result(timeout=WATCH_TIMEOUT + 1)
                    finally:
                        probe.result(timeout=2 * REQUEST_TIMEOUT + 1)
            assert frame_count >= 2, "768 个独立文件通知必须跨帧完整交付"
            assert any(begin <= last_event_at and end >= mutation_start for begin, end in samples), (
                "没有与解包 / 通知重叠的成功 /ready + whoami 响应，不能证明期间仍可用"
            )
            listed = me.must(
                "fs_list", {"workspace": workspace, "path": watched}, timeout=REQUEST_TIMEOUT
            )
            assert {entry["name"] for entry in listed["entries"]} == expected, "文件集与上传 zip 不一致"


TREE_FILE_COUNT = 5000
TREE_TIMEOUT = 2.0


@pytest.mark.case("F-11")
def test_large_workspace_file_list_is_complete_and_fast(me: Node) -> None:
    """[引擎中立][A]：两引擎的文件浏览器筛选和 @ 共用节点 fs_tree。"""
    with _owned_workspace(me) as workspace:
        archive_path = f"{acc_name('tree')}.zip"
        # 50 个顶层目录 × 每个下面 4 层，文件分散在各层，最深的在第 5 层。
        names = [
            "/".join(f"d{index % 50:02d}" if level == 0 else f"l{level}" for level in range(index % 5 + 1))
            + f"/acc-file-{index:04d}.txt"
            for index in range(TREE_FILE_COUNT)
        ]
        _upload_zip(me, workspace, archive_path, names)
        me.must(
            "fs_extract_archive",
            {"workspace": workspace, "path": archive_path, "dest_prefix": "", "delete_archive": True},
            timeout=WATCH_TIMEOUT,
        )

        begin = time.monotonic()
        tree = me.must("fs_tree", {"workspace": workspace, "cap": 20000, "max_depth": 12}, timeout=15)
        elapsed = time.monotonic() - begin

        files = {item["relPath"] for item in tree["items"] if item["type"] == "file"}
        assert set(names) <= files, f"清单缺了 {len(set(names) - files)} 个文件"
        assert not tree["truncated"], "5000 个文件不应被截断"
        assert "d04/l1/l2/l3/l4/acc-file-0004.txt" in files
        assert elapsed < TREE_TIMEOUT, f"fs_tree 耗时 {elapsed:.2f}s"


#: 调用方自己给的清单额度（远小于清单全量）。
SMALL_TREE_BUDGET = 1024 * 1024
LONG_TREE_FILE_COUNT = 15000
