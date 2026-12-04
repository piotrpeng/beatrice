"""AWB /review 第一眼证据：git status + 带上限的 diff（对齐桌面 reviewEvidence）。

桌面 /review 在本机任务上会读本地 git 状态和补丁；AWB 会话的工作区在
Server 上，桌面读不到。本模块在 Server 工作区真实路径上跑只读 git，返回
与桌面 ReviewWorkspaceEvidence 对齐的结构化证据（status 摘要 + staged/
unstaged 补丁 + 分支 diff + 上限与脱敏标记），桌面复用现有 buildReviewPrompt
组装评审 prompt，不新造证据格式。

所有函数只读，不写 index / HEAD / refs。
"""

from __future__ import annotations

import os
import re
import stat
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from awb_node.git.git_probe import run_git

# 与桌面 isReviewSensitiveCredentialPath 对齐的简化凭证路径规则。
# 命中即从证据中排除（不进入 prompt、不进入摘要的正文）。
_SENSITIVE_PATH_RE = re.compile(
    r"(^|/)(\.env|\.env\..*|\.git-credentials|id_rsa|id_dsa|id_ecdsa|id_ed25519|"
    r".*\.(pem|p12|pfx|key|jks|keystore)|\.npmrc|\.pypirc|\.netrc|"
    r"credentials\.json|secrets?\.(ya?ml|json)|\.ssh/.*)$",
    re.IGNORECASE,
)

# 与桌面 reviewPrompt.MAX_DIFF_CHARS 对齐的补丁字符上限。
MAX_DIFF_CHARS = 180_000
# 单文件补丁超过该长度 → 视为大文件，patch 置空只留摘要。
MAX_PATCH_CHARS_PER_FILE = 60_000
# 变更文件数超过该值 → 触发 file-count 上限（只给摘要）。
MAX_DIFF_FILES = 64
# 二进制文件超过该数量 → 超出部分只留摘要。
MAX_BINARY_FILES = 8
# 桌面 reviewEvidence 的 LARGE_TEXT 阈值（超过按大文本处理）。
LARGE_TEXT_THRESHOLD_BYTES = 4_400_000


def is_sensitive_path(path: str) -> bool:
    return bool(_SENSITIVE_PATH_RE.search(path.replace("\\", "/")))


@dataclass(frozen=True)
class _GitRunner:
    """绑定了仓库与 operator 身份的只读 git 执行器。

    身份跟着执行器走而不是逐个函数传参：这一份证据要跑十几条 git，每条都带
    uid/gid 参数只会让人漏掉一条——漏掉的那条就是以 root 跑在用户仓库里。
    降权与环境白名单见 git_probe。
    """

    root: Path
    uid: int | None
    gid: int | None

    def raw(self, *args: str, timeout: int = 60) -> subprocess.CompletedProcess[str]:
        """跑一条 git，不判退出码（调用方自己认哪些码算成功）。"""
        return run_git(
            self.root, list(args), uid=self.uid, gid=self.gid, timeout=timeout, text=True
        )

    def run(self, *args: str, timeout: int = 60) -> subprocess.CompletedProcess[str]:
        proc = self.raw(*args, timeout=timeout)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or "").strip() or f"git {' '.join(args)} 失败")
        return proc

    def optional(self, *args: str) -> str:
        """失败返回空串（证据尽力而为，不因单条命令失败而放弃整份证据）。"""
        try:
            return self.run(*args).stdout
        except (OSError, subprocess.SubprocessError, RuntimeError):
            return ""


# ── porcelain v1 status 解析 ──────────────────────────────────────────────

_STATUS_CODES = {
    "A": "added",
    "M": "modified",
    "D": "deleted",
    "R": "renamed",
    "C": "copied",
    "T": "typechange",
    "U": "unmerged",
}


def _status_kind(code: str) -> str:
    return _STATUS_CODES.get(code[0] if code else "", "unknown")


def parse_status_porcelain(text: str) -> list[dict[str, Any]]:
    """解析 `git status --porcelain=v1`，返回每行 {path, oldPath, index, worktree, untracked}。"""
    entries: list[dict[str, Any]] = []
    for raw in text.splitlines():
        line = raw.rstrip("\n")
        if len(line) < 4:
            continue
        xy, rest = line[:2], line[3:]
        index, worktree = xy[0], xy[1]
        untracked = xy == "??"
        path = rest
        old_path: str | None = None
        # 重命名/复制：`R  old -> new`（git 可能加引号；简化按 " -> " 切）
        if index in ("R", "C") and " -> " in rest:
            old_path, _, path = rest.partition(" -> ")
        entries.append(
            {
                "path": path,
                "old_path": old_path,
                "index": _status_kind(index),
                "worktree": _status_kind(worktree),
                "untracked": untracked,
                "unmerged": index == "U" or worktree == "U",
            }
        )
    return entries


# ── diff 解析（git diff --numstat + --no-color） ──────────────────────────

def _parse_numstat(text: str) -> dict[str, tuple[int, int, bool]]:
    """`git diff --numstat` → {path: (additions, deletions, is_binary)}。

    numstat 行格式：`adds\tdels\tpath`；二进制/无法统计的文件是 `-\t-\tpath`。
    """
    out: dict[str, tuple[int, int, bool]] = {}
    for line in text.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        adds_s, dels_s, path = parts[0], parts[1], parts[2]
        if adds_s == "-" or dels_s == "-":
            out[path] = (0, 0, True)
            continue
        try:
            out[path] = (int(adds_s), int(dels_s), False)
        except ValueError:
            out[path] = (0, 0, True)
    return out


def _split_patch_blocks(patch: str) -> list[dict[str, str]]:
    """按 `diff --git ` 头切分一份组合 diff 为按文件的块。

    返回 [{header, patch, path, old_path}]。header 为 `diff --git ...` 起始行
    （含随后的 index/---/+++ 行），patch 为该文件的完整文本。
    """
    blocks: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    for line in patch.splitlines(keepends=True):
        if line.startswith("diff --git "):
            if current is not None:
                blocks.append(current)
            current = {"header": "", "patch": ""}
            current["header"] += line
            continue
        if current is None:
            continue
        if current["header"] and (
            line.startswith("index ") or line.startswith("--- ") or line.startswith("+++ ")
        ):
            current["header"] += line
        else:
            current["patch"] += line
    if current is not None:
        blocks.append(current)

    for block in blocks:
        # 从 header 提取路径（`a/x b/y` 或 `a/x b/x`；引号剥除）
        m = re.search(r"^diff --git a/(.*?) b/(.*?)$", block["header"], re.MULTILINE)
        if m:
            block["path"] = m.group(2).strip('"')
            old = m.group(1).strip('"')
            block["old_path"] = None if old == block["path"] else old
        else:
            block["path"] = ""
            block["old_path"] = None
        block["header"] = block["header"].rstrip("\n")
        block["patch"] = block["patch"].rstrip("\n")
    return blocks


def _build_file_diff(
    path: str,
    old_path: str | None,
    source: str,
    status: str,
    additions: int,
    deletions: int,
    is_binary: bool,
    is_submodule: bool,
    header: str,
    patch: str,
    omitted_sensitive: list[str],
) -> dict[str, Any] | None:
    if is_sensitive_path(path) or (old_path and is_sensitive_path(old_path)):
        omitted_sensitive.append(path)
        return None
    diff: dict[str, Any] = {
        "path": path,
        "old_path": old_path,
        "source": source,
        "status": status,
        "additions": additions,
        "deletions": deletions,
        "is_binary": is_binary,
        "is_submodule": is_submodule,
        "is_too_large": len(patch) > MAX_PATCH_CHARS_PER_FILE,
        "raw_header": header,
    }
    if not is_binary and not diff["is_too_large"]:
        diff["raw_patch"] = patch
    return diff


def _read_diffs(git: _GitRunner, source: str, extra_args: list[str]) -> dict[str, Any]:
    """读取一个 diff bucket（staged/unstaged）。返回 {diffs, capped, omitted}。

    先读 numstat：文件数 / 改动行数 / 二进制数任一超限就只给摘要，不再生成整份 patch
    （那是这条 RPC 最贵的一步，超限时生成完也会被丢掉）。
    """
    numstat = _parse_numstat(git.optional("diff", *extra_args, "--numstat"))
    entries: list[dict[str, Any]] = []
    omitted_sensitive: list[str] = []
    binary_count = 0
    for path, (adds, dels, is_binary) in numstat.items():
        if is_sensitive_path(path):
            omitted_sensitive.append(path)
            continue
        if is_binary:
            binary_count += 1
        entries.append({"path": path, "old_path": None, "source": source, "status": "modified",
                        "additions": adds, "deletions": dels, "is_binary": is_binary,
                        "is_submodule": False})
    total_changed = sum(d["additions"] + d["deletions"] for d in entries)
    if (len(entries) > MAX_DIFF_FILES or total_changed > 12_000
            or binary_count > MAX_BINARY_FILES):
        return {"diffs": [], "capped": _capped_from_entries(entries, total_changed, 0),
                "omitted": len(omitted_sensitive)}

    patch_text = git.optional("diff", *extra_args, "--no-color")
    blocks = _split_patch_blocks(patch_text)
    diffs: list[dict[str, Any]] = []
    for block in blocks:
        path = block.get("path", "")
        if not path:
            continue
        adds, dels, is_binary = numstat.get(path, (0, 0, False))
        is_submodule = block["header"].startswith("Submodule ") or "160000" in block["header"]
        file_diff = _build_file_diff(
            path,
            block.get("old_path"),
            source,
            "modified",
            adds,
            dels,
            is_binary,
            is_submodule,
            block.get("header", ""),
            block.get("patch", ""),
            omitted_sensitive,
        )
        if file_diff is None:
            continue
        diffs.append(file_diff)

    capped = None
    total_changed = sum(d["additions"] + d["deletions"] for d in diffs)
    total_bytes = sum(len(d.get("raw_patch", "") or "") for d in diffs)
    if len(diffs) > MAX_DIFF_FILES:
        capped = _capped_from_entries(diffs, total_changed, total_bytes)
        diffs = []
    elif total_changed > 12_000 or total_bytes > MAX_DIFF_CHARS or binary_count > MAX_BINARY_FILES:
        capped = _capped_from_entries(diffs, total_changed, total_bytes)
        diffs = []
    return {"diffs": diffs, "capped": capped, "omitted": len(omitted_sensitive)}


def _capped_from_entries(entries: list[dict[str, Any]], total_changed: int,
                         total_bytes: int) -> dict[str, Any]:
    return {
        "reason": "file-count" if len(entries) > MAX_DIFF_FILES else (
            "changed-lines" if total_changed > 12_000 else "changed-bytes"),
        "stats": {"file_count": len(entries), "total_changed_lines": total_changed,
                  "total_changed_bytes": total_bytes},
        "files": [
            {"path": d["path"], "old_path": d.get("old_path"), "source": d["source"],
             "status": d["status"], "additions": d["additions"], "deletions": d["deletions"],
             "is_binary": d["is_binary"], "is_submodule": d["is_submodule"]}
            for d in entries
        ],
    }


def _omitted_untracked(path: str) -> dict[str, Any]:
    """未跟踪文件只给摘要、不带 patch 的行（太大 / 不是普通文件 / 单文件超时）。"""
    return {
        "path": path,
        "old_path": None,
        "source": "unstaged",
        "status": "added",
        "additions": 0,
        "deletions": 0,
        "is_binary": False,
        "is_submodule": False,
        "is_too_large": True,
        "raw_header": f"diff --git a/{path} b/{path}",
    }


def _read_untracked_diffs(
    git: _GitRunner,
    paths: list[str],
    omitted_sensitive: list[str],
) -> list[dict[str, Any]]:
    """未跟踪文件不进 git diff；用 `git diff --no-index /dev/null <file>` 生成新增补丁。

    `git diff --no-index` 在有差异时退出码为 1（正常），0 表示无差异，其它为错误。

    每个文件先 stat：不存在的、不是普通文件的直接跳过；超过大文本阈值的不读内容，只留
    摘要；最多读 MAX_DIFF_FILES 个，避免一屏未跟踪文件各起一条 git。单个文件超时也
    只把这一个标成已省略——整份证据不因此退化成 unknown。
    """
    diffs: list[dict[str, Any]] = []
    for path in paths[:MAX_DIFF_FILES]:
        if is_sensitive_path(path):
            omitted_sensitive.append(path)
            continue
        try:
            st = os.lstat(git.root / path)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        if st.st_size > LARGE_TEXT_THRESHOLD_BYTES:
            diffs.append(_omitted_untracked(path))
            continue
        try:
            proc = git.raw("diff", "--no-index", "--no-color", "--", "/dev/null", path)
        except subprocess.TimeoutExpired:
            diffs.append(_omitted_untracked(path))
            continue
        if proc.returncode not in (0, 1):
            continue
        patch = proc.stdout.strip()
        if not patch:
            continue
        adds = sum(1 for line in patch.splitlines() if line.startswith("+") and not line.startswith("+++"))
        dels = sum(1 for line in patch.splitlines() if line.startswith("-") and not line.startswith("---"))
        header = patch.splitlines()[0] if patch else f"diff --git a/{path} b/{path}"
        is_too_large = len(patch) > MAX_PATCH_CHARS_PER_FILE
        diffs.append(
            {
                "path": path,
                "old_path": None,
                "source": "unstaged",
                "status": "added",
                "additions": adds,
                "deletions": dels,
                "is_binary": False,
                "is_submodule": False,
                "is_too_large": is_too_large,
                "raw_header": header,
                **({} if is_too_large else {"raw_patch": patch}),
            }
        )
    return diffs


def _read_branch_evidence(git: _GitRunner) -> dict[str, Any] | None:
    """本分支相对基线的已提交 diff：取 upstream，退化为 origin/<default> / 本地 main。

    与桌面 loadReviewBranchEvidence 一致：不论工作区有没有未提交变更都读分支，
    审查覆盖「分支提交 + 未提交修改」，避免未提交修改把已提交的部分藏掉。
    """
    head = git.optional("rev-parse", "HEAD").strip()
    branch = git.optional("symbolic-ref", "--quiet", "--short", "HEAD").strip()
    if not head or not branch:
        return None
    upstream = git.optional("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}").strip()
    base_ref = upstream or ""
    if not base_ref:
        for candidate in ("origin/main", "origin/master", "main", "master"):
            if git.optional("rev-parse", "--verify", "--quiet", candidate):
                base_ref = candidate
                break
    if not base_ref:
        return None
    base_oid = git.optional("rev-parse", base_ref).strip()
    merge_base = git.optional("merge-base", base_ref, "HEAD").strip()
    if not base_oid or not merge_base:
        return None
    numstat = _parse_numstat(git.optional("diff", "--numstat", merge_base, "HEAD"))
    entries: list[dict[str, Any]] = []
    omitted_sensitive: list[str] = []
    binary_count = 0
    for path, (adds, dels, is_binary) in numstat.items():
        if is_sensitive_path(path):
            omitted_sensitive.append(path)
            continue
        if is_binary:
            binary_count += 1
        entries.append({"path": path, "old_path": None, "source": "branch", "status": "modified",
                        "additions": adds, "deletions": dels, "is_binary": is_binary,
                        "is_submodule": False})
    total_changed = sum(d["additions"] + d["deletions"] for d in entries)
    capped = None
    diffs: list[dict[str, Any]] = []
    if (len(entries) > MAX_DIFF_FILES or total_changed > 12_000
            or binary_count > MAX_BINARY_FILES):
        capped = _capped_from_entries(entries, total_changed, 0)
    else:
        patch_text = git.optional("diff", "--no-color", merge_base, "HEAD")
        blocks = _split_patch_blocks(patch_text)
        for block in blocks:
            path = block.get("path", "")
            if not path:
                continue
            adds, dels, is_binary = numstat.get(path, (0, 0, False))
            file_diff = _build_file_diff(
                path,
                block.get("old_path"),
                "branch",
                "modified",
                adds,
                dels,
                is_binary,
                "160000" in block["header"],
                block.get("header", ""),
                block.get("patch", ""),
                omitted_sensitive,
            )
            if file_diff is None:
                continue
            diffs.append(file_diff)
        total_changed = sum(d["additions"] + d["deletions"] for d in diffs)
        total_bytes = sum(len(d.get("raw_patch", "") or "") for d in diffs)
        if (len(diffs) > MAX_DIFF_FILES or total_changed > 12_000
                or total_bytes > MAX_DIFF_CHARS or binary_count > MAX_BINARY_FILES):
            capped = _capped_from_entries(diffs, total_changed, total_bytes)
            diffs = []
    if not diffs and not capped:
        return None
    return {
        "base_ref": base_ref,
        "base_oid": base_oid,
        "merge_base_oid": merge_base,
        "head_oid": head,
        "file_count": len(diffs) + (capped["stats"]["file_count"] if capped else 0),
        "diffs": diffs,
        "capped": capped,
        "sensitive_files_omitted": len(omitted_sensitive),
    }


def collect_git_evidence(
    root: Path,
    *,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    """收集 AWB 评审证据。任何阶段失败都返回 disabled 摘要而非抛错。"""
    root = Path(root).resolve()
    git = _GitRunner(root, uid, gid)
    out: dict[str, Any] = {
        "dirty": False,
        "total_files": 0,
        "staged_files": 0,
        "unstaged_files": 0,
        "untracked_files": 0,
        "disabled_reason": None,
        "disabled_message": None,
        "diffs": {"staged": [], "unstaged": []},
        "capped": {"staged": None, "unstaged": None},
        "sensitive_files_omitted": 0,
        "branch": None,
        "head_oid": None,
        "branch_name": None,
        "repo_root": None,
        "is_git_repo": False,
    }
    try:
        git.run("rev-parse", "--is-inside-work-tree")
    except RuntimeError:
        out["disabled_reason"] = "non-git"
        out["disabled_message"] = "当前工作区不是 git 仓库"
        return out
    try:
        toplevel = git.run("rev-parse", "--show-toplevel").stdout.strip()
    except RuntimeError:
        out["disabled_reason"] = "git-unavailable"
        out["disabled_message"] = "无法读取 git 仓库根目录"
        return out
    out["repo_root"] = toplevel
    out["is_git_repo"] = True
    out["head_oid"] = git.optional("rev-parse", "HEAD").strip() or None
    branch = git.optional("symbolic-ref", "--quiet", "--short", "HEAD").strip()
    out["branch_name"] = branch or None

    status_text = git.optional("status", "--porcelain=v1")
    entries = parse_status_porcelain(status_text)
    staged_entries = [e for e in entries if e["index"] not in ("", "?", " ") and not e["untracked"]]
    unstaged_entries = [
        e for e in entries
        if not e["untracked"] and e["worktree"] not in ("", "?")
    ]
    untracked_entries = [e for e in entries if e["untracked"]]
    out["total_files"] = len(entries)
    out["staged_files"] = len(staged_entries)
    out["unstaged_files"] = len(unstaged_entries)
    out["untracked_files"] = len(untracked_entries)
    out["dirty"] = len(entries) > 0

    staged = _read_diffs(git, "staged", ["--cached"])
    unstaged = _read_diffs(git, "unstaged", [])
    untracked_omitted: list[str] = []
    untracked_diffs = _read_untracked_diffs(
        git,
        [e["path"] for e in untracked_entries],
        untracked_omitted,
    )
    omitted_sensitive = staged["omitted"] + unstaged["omitted"] + len(untracked_omitted)
    # 未跟踪补丁并入 unstaged bucket（桌面 diffReader 同语义：新文件以 unstaged 呈现）。
    all_unstaged = unstaged["diffs"] + untracked_diffs
    if unstaged["capped"] is None and len(all_unstaged) > MAX_DIFF_FILES:
        total_changed = sum(d["additions"] + d["deletions"] for d in all_unstaged)
        total_bytes = sum(len(d.get("raw_patch", "") or "") for d in all_unstaged)
        unstaged["capped"] = {
            "reason": "file-count",
            "stats": {"file_count": len(all_unstaged), "total_changed_lines": total_changed, "total_changed_bytes": total_bytes},
            "files": [
                {"path": d["path"], "old_path": d.get("old_path"), "source": "unstaged", "status": d["status"],
                 "additions": d["additions"], "deletions": d["deletions"],
                 "is_binary": d["is_binary"], "is_submodule": d["is_submodule"]}
                for d in all_unstaged
            ],
        }
        all_unstaged = []
    out["diffs"]["staged"] = staged["diffs"]
    out["diffs"]["unstaged"] = all_unstaged
    out["capped"]["staged"] = staged["capped"]
    out["capped"]["unstaged"] = unstaged["capped"]
    out["sensitive_files_omitted"] = omitted_sensitive

    out["branch"] = _read_branch_evidence(git)
    return out
