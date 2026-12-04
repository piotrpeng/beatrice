"""员工正文里的本地图换成附件：节点收尾时只动工作区里读得到的图，其余原样保留。"""

from __future__ import annotations

from pathlib import Path

import pytest

from awb_node.team import reply_images
from awb_node.team.reply_images import inline_local_images


def recorder(sent: list[tuple[str, bytes, str]]):
    def upload(name: str, data: bytes, ctype: str) -> str:
        sent.append((name, data, ctype))
        return f"blob-{len(sent)}"

    return upload


def test_workspace_image_is_uploaded_and_rewritten(tmp_path: Path) -> None:
    (tmp_path / "out").mkdir()
    (tmp_path / "out" / "cat.png").write_bytes(b"png-bytes")
    sent: list[tuple[str, bytes, str]] = []
    text = inline_local_images("看 ![猫](./out/cat.png) 完", root=tmp_path, trusted_root=tmp_path, upload=recorder(sent))
    assert text == "看 ![猫](attachment://blob-1) 完"
    assert sent == [("cat.png", b"png-bytes", "image/png")]


def test_absolute_path_inside_workspace_is_accepted(tmp_path: Path) -> None:
    (tmp_path / "shot.jpg").write_bytes(b"jpg")
    sent: list[tuple[str, bytes, str]] = []
    text = inline_local_images(f"![截图]({tmp_path / 'shot.jpg'})", root=tmp_path, trusted_root=tmp_path, upload=recorder(sent))
    assert text == "![截图](attachment://blob-1)"
    assert sent[0][2] == "image/jpeg"


def test_paths_that_leave_the_workspace_are_kept(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    (tmp_path / "outside.png").write_bytes(b"secret")
    (ws / "link.png").symlink_to(tmp_path / "outside.png")
    text = f"![上一级](../outside.png) ![软链](link.png) ![绝对](" + str(tmp_path / "outside.png") + ")"
    sent: list[tuple[str, bytes, str]] = []
    assert inline_local_images(text, root=ws, trusted_root=tmp_path, upload=recorder(sent)) == text
    assert sent == []


def test_other_sources_are_kept_as_written(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / "notes.txt").write_text("x")
    (tmp_path / "big.png").write_bytes(b"0123456789")
    monkeypatch.setattr(reply_images, "MAX_IMAGE_BYTES", 4)
    text = ("![文本](notes.txt) ![外链](https://x.test/a.png) ![内嵌](data:image/png;base64,AA) "
            "![附件](attachment://blob-9) ![不存在](none.png) ![超大](big.png)")
    sent: list[tuple[str, bytes, str]] = []
    assert inline_local_images(text, root=tmp_path, trusted_root=tmp_path, upload=recorder(sent)) == text
    assert sent == []


def test_failed_upload_keeps_the_path(tmp_path: Path) -> None:
    (tmp_path / "cat.png").write_bytes(b"png")
    text = "![猫](cat.png)"
    assert inline_local_images(text, root=tmp_path, trusted_root=tmp_path, upload=lambda *_: None) == text


def test_workspace_swapped_for_a_symlink_is_not_read(tmp_path: Path) -> None:
    """员工把工位目录本身换成指向别处的软链，再放一个看着是图片的链接：节点按 personal root 逐级打开，读不到。"""
    secret = tmp_path / "secret"
    secret.mkdir()
    (secret / "shadow.png").write_bytes(b"root-only")
    personal = tmp_path / "personal"
    (personal / "workspaces").mkdir(parents=True)
    ws = personal / "workspaces" / "w1"
    ws.symlink_to(secret)
    sent: list[tuple[str, bytes, str]] = []
    text = f"![x](shadow.png) ![y]({ws / 'shadow.png'})"
    assert inline_local_images(text, root=ws, trusted_root=personal, upload=recorder(sent)) == text
    assert sent == []


def test_real_workspace_under_personal_root_still_works(tmp_path: Path) -> None:
    ws = tmp_path / "workspaces" / "w1"
    (ws / "out").mkdir(parents=True)
    (ws / "out" / "cat.png").write_bytes(b"png")
    sent: list[tuple[str, bytes, str]] = []
    text = inline_local_images("![猫](out/cat.png)", root=ws, trusted_root=tmp_path, upload=recorder(sent))
    assert text == "![猫](attachment://blob-1)" and sent == [("cat.png", b"png", "image/png")]
