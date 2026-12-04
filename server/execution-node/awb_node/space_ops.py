"""控制面调过来的空间清理操作：浏览、扫描、清理。

判定在 ``awb_common.space``（root 身份只读 ``lstat``）。删除不进回收站，直接删：
账号的东西以账号自己的身份在 /cmd 那套沙箱里跑 ``rm``——内核和挂载表决定它够得到哪里；
节点数据目录里节点自己的文件（日志、旧引擎版本、已删账号遗留的目录）以 root 删，
``--one-file-system`` 不跨挂载点。``operators/<现有账号>/...`` 一律转成那个账号的清理。
"""

from __future__ import annotations

import logging
import os
import re
import subprocess
import time
from pathlib import Path
from typing import Any, Callable

from awb_common import space
from awb_common.node_ops import NodeOpsError
from awb_common.store.types import Operator

log = logging.getLogger("awb.space")

#: 一次清理最长等多久（大缓存目录要 rm 很多文件）
RUN_TIMEOUT_SEC = 1800.0
_ORDER_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")

# $1 = personal_root；stdin 每行一条相对路径。只读目录（go mod 缓存）先补上写权限再删。
PURGE_SCRIPT = r"""
root=$1
while IFS= read -r rel; do
  p="$root/$rel"
  if [ -d "$p" ] && [ ! -L "$p" ]; then chmod -R u+w -- "$p" 2>/dev/null; fi
  rm -rf -- "$p" 2>/dev/null
  if [ -e "$p" ] || [ -L "$p" ]; then echo err; else echo ok; fi
done
"""

Spawn = Callable[[list[str]], subprocess.Popen]


def _run(spawn: Spawn, script: str, args: list[str], stdin: str = "") -> list[str]:
    proc = spawn(["sh", "-c", script, "sh", *args])
    try:
        out, err = proc.communicate(stdin.encode("utf-8"), timeout=RUN_TIMEOUT_SEC)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise NodeOpsError("cleanup timed out", "space_timeout") from None
    if proc.returncode:
        raise NodeOpsError(err.decode("utf-8", "replace").strip() or f"exit {proc.returncode}", "space_exec_failed")
    return out.decode("utf-8", "replace").splitlines()


class SpaceOps:
    def __init__(
        self,
        node_ops: Any,
        *,
        spawn_for: Callable[[Operator], Spawn] | None = None,
        proc_root: str = "/proc",
        now: Callable[[], float] = time.time,
    ) -> None:
        self.node_ops = node_ops
        self.proc_root = proc_root
        self.now = now
        self._spawn_for = spawn_for or self._sandbox_spawn

    def _sandbox_spawn(self, operator: Operator) -> Spawn:
        from awb_node.workspace.operator_fs import operator_spawn

        # 账号超额时 /cmd 沙箱会把个人目录挂成只读；清理恰恰在这时最要紧，不能被它挡住。
        return operator_spawn(self.node_ops.settings, operator, enforce_quota=False)

    def _operator(self, params: dict[str, Any]) -> Operator:
        if not str(params.get("user_id") or "").strip():
            raise NodeOpsError("user_id required", "bad_params")
        return self.node_ops._operator({"user_id": params["user_id"]})  # noqa: SLF001

    @staticmethod
    def _rel(raw: Any) -> str:
        try:
            return space.normalize_rel(raw)
        except space.SpaceError as error:
            raise NodeOpsError(str(error), error.code) from error

    @staticmethod
    def _items(raw: Any) -> dict[str, dict[str, Any]]:
        try:
            return space.normalize_items(raw)
        except space.SpaceError as error:
            raise NodeOpsError(str(error), error.code) from error

    # -- 浏览 / 扫描 ---------------------------------------------------------

    def _node_view(self) -> space.NodeView:
        data = Path(self.node_ops.settings.data_dir)
        accounts = {Path(op.personal_root).name: op.name for op in self.node_ops.store.list_operators()}
        keep: set[str] = set()
        engines = data / space.ENGINES_DIR
        for engine in os.listdir(engines) if engines.is_dir() else []:
            for link in ("current", "previous"):
                target = engines / engine / link
                if target.is_symlink():
                    try:
                        rel = Path(os.path.realpath(target)).relative_to(data.resolve())
                    except ValueError:
                        continue
                    keep.add("/".join(rel.parts[:4]))
        return space.NodeView(accounts=accounts, keep=frozenset(keep))

    def list(self, params: dict[str, Any]) -> dict[str, Any]:
        rel = self._rel(params.get("path"))
        refresh = bool(params.get("refresh"))
        try:
            if params.get("scope") != "node":
                return space.list_dir(Path(self._operator(params).personal_root), rel, refresh=refresh)
            view = self._node_view()
            owned = space.account_path(rel, view)
            if owned is None:
                return space.list_dir(Path(self.node_ops.settings.data_dir), rel, node=view, refresh=refresh)
            # 现有账号的目录：按账号的规则列，路径换回节点数据目录下的写法
            name, sub = owned
            prefix = rel[: len(rel) - len(sub)].rstrip("/") + "/"
            listing = space.list_dir(Path(self._operator({"user_id": name}).personal_root), sub, refresh=refresh)
            for entry in listing["entries"]:
                entry["path"] = prefix + entry["path"]
            return {"path": rel, "entries": listing["entries"]}
        except space.SpaceError as error:
            raise NodeOpsError(str(error), error.code) from error

    def scan(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        root = Path(operator.personal_root)
        scans = space.scan_items(root, self._items(params.get("items")), now=self.now())
        return {
            "items": {key: scan.view() for key, scan in scans.items()},
            "top_files": space.top_files(root) if params.get("top_files") else [],
        }

    # -- 清理 ---------------------------------------------------------------

    @staticmethod
    def _order_id(params: dict[str, Any]) -> str:
        order_id = str(params.get("order_id") or "")
        if not _ORDER_ID.match(order_id):
            raise NodeOpsError("order_id required", "bad_params")
        return order_id

    def clean(self, params: dict[str, Any]) -> dict[str, Any]:
        if params.get("scope") == "node":
            return self._clean_node(params)
        operator = self._operator(params)
        order_id = self._order_id(params)
        root = Path(operator.personal_root)
        skipped: list[dict[str, str]] = []
        candidates: list[space.Unit] = []
        if params.get("paths") is not None:
            for raw in params.get("paths") or []:
                for rel in space.expand_path(root, self._rel(raw)):
                    checked = self._check_path(root, rel)
                    if isinstance(checked, str):
                        skipped.append({"path": rel, "reason": checked})
                    else:
                        candidates.append(checked)
        else:
            # 执行时按同一套规则重新判一次：预览之后被改过、已不符合条件的不会在这里
            scans = space.scan_items(root, self._items(params.get("items")), now=self.now())
            candidates = [u for scan in scans.values() for u in scan.units if not space.is_protected(u.rel)]
        opened = space.open_paths(int(operator.unix_uid), self.proc_root) if operator.unix_uid is not None else set()
        ready: list[space.Unit] = []
        for unit in candidates:
            if space.in_use(str(root / unit.rel), opened):
                skipped.append({"path": unit.rel, "reason": "space_in_use"})
            else:
                ready.append(unit)
        cleaned: list[str] = []
        failed: list[str] = []
        freed = 0
        if ready:
            lines = _run(self._spawn_for(operator), PURGE_SCRIPT, [str(root)], "".join(f"{u.rel}\n" for u in ready))
            for unit, status in zip(ready, lines + ["err"] * (len(ready) - len(lines))):
                if status == "ok":
                    cleaned.append(unit.rel)
                    freed += unit.bytes
                else:
                    failed.append(unit.rel)
        self._invalidate(operator)
        log.info(
            "space clean user=%s order=%s cleaned=%d skipped=%d failed=%d freed=%d",
            operator.name, order_id, len(cleaned), len(skipped), len(failed), freed,
        )
        return {"cleaned": cleaned, "skipped": skipped, "failed": failed, "freed_bytes": freed}

    @staticmethod
    def _check_path(root: Path, rel: str) -> space.Unit | str:
        if not rel or space.is_protected(rel):
            return "space_path_protected"
        if space.has_symlink_parent(root, rel):
            return "space_path_invalid"
        target = root / rel
        if not os.path.lexists(target):
            return "space_path_missing"
        stats = space.tree_stats(target)
        if stats.has_protected and space._under(rel, "home"):  # noqa: SLF001
            return "space_path_protected"
        return space.Unit(rel, stats.bytes)

    def _invalidate(self, operator: Operator) -> None:
        from awb_common.quota import disk as quota

        quota.invalidate(operator.personal_root)
        space.STATS_CACHE.clear()

    def _clean_node(self, params: dict[str, Any]) -> dict[str, Any]:
        """节点数据目录里按路径删。现有账号目录下的转成账号清理，其余按节点规则以 root 删。"""
        order_id = self._order_id(params)
        paths = params.get("paths")
        if not isinstance(paths, list) or not paths:
            raise NodeOpsError("paths required", "bad_params")
        data = Path(self.node_ops.settings.data_dir)
        view = self._node_view()
        per_account: dict[str, list[tuple[str, str]]] = {}
        units: list[space.Unit] = []
        out: dict[str, Any] = {"cleaned": [], "skipped": [], "failed": [], "freed_bytes": 0}
        for raw in paths:
            rel = self._rel(raw)
            owned = space.account_path(rel, view) if rel else None
            if owned and owned[1]:
                per_account.setdefault(owned[0], []).append((rel, owned[1]))
                continue
            target = data / rel
            if not rel or space.node_reason(rel, view, is_dir=target.is_dir() and not target.is_symlink()):
                out["skipped"].append({"path": rel, "reason": "space_path_protected"})
            elif space.has_symlink_parent(data, rel):
                out["skipped"].append({"path": rel, "reason": "space_path_invalid"})
            elif not os.path.lexists(target):
                out["skipped"].append({"path": rel, "reason": "space_path_missing"})
            else:
                units.append(space.Unit(rel, space.tree_stats(target).bytes))
        opened = space.open_paths(None, self.proc_root) if units else set()
        for unit in units:
            target = data / unit.rel
            if space.in_use(str(target), opened):
                out["skipped"].append({"path": unit.rel, "reason": "space_in_use"})
                continue
            subprocess.run(["rm", "-rf", "--one-file-system", "--", str(target)], capture_output=True, timeout=RUN_TIMEOUT_SEC)
            if os.path.lexists(target):
                out["failed"].append(unit.rel)
            else:
                out["cleaned"].append(unit.rel)
                out["freed_bytes"] += unit.bytes
        for name, pairs in per_account.items():
            back = {sub: rel for rel, sub in pairs}
            result = self.clean({"user_id": name, "order_id": order_id, "paths": [sub for _rel, sub in pairs]})
            out["cleaned"] += [back.get(p, p) for p in result["cleaned"]]
            out["failed"] += [back.get(p, p) for p in result["failed"]]
            out["skipped"] += [{**x, "path": back.get(x["path"], x["path"])} for x in result["skipped"]]
            out["freed_bytes"] += result["freed_bytes"]
        space.STATS_CACHE.clear()
        log.info(
            "space clean node order=%s cleaned=%d skipped=%d failed=%d freed=%d",
            order_id, len(out["cleaned"]), len(out["skipped"]), len(out["failed"]), out["freed_bytes"],
        )
        return out


def admin_handlers(node_ops: Any, ops: SpaceOps | None = None) -> dict[str, Callable[[dict[str, Any]], Any]]:
    ops = ops or SpaceOps(node_ops)
    return {
        "space_list": ops.list,
        "space_scan": ops.scan,
        "space_clean": ops.clean,
    }
