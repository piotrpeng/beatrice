from __future__ import annotations

import hashlib
import json
import logging
import os
import stat
import tempfile
from pathlib import Path
from typing import Any, Callable

from awb_common import json_codec
from awb_common.config import Settings
from awb_common.engine import VALID_ENGINES
from awb_common.isolation import (
    allocate_unix_uid,
    doctor_operator,
    ensure_unix_user,
    ensure_os_tree,
    is_posix,
    registered_workspace_root_stat,
    repair_os_tree,
)
from awb_common.store.base import Store
from awb_common.store.types import UNCHANGED, Operator

# 修复标记只信 root 写的（uid, gid）；非 root 的开发工作区由 conftest 换成当前身份。
REPAIR_MARKER_OWNER = (0, 0)

log = logging.getLogger("awb.admin")

#: 停用 / 删号 / 清数据前，先让节点上还在替这个账号干活的组件收尾（如 Team 运行线程），
#: 再停引擎、删目录；否则收尾时会按旧账号把个人目录建回来。节点启动时注册。
OPERATOR_STOP_HOOKS: list[Callable[[Operator], None]] = []


def _engine_from_params(params: dict[str, Any]) -> str:
    """从 RPC 参数取引擎；必填，缺了或传错直接报错。"""
    raw = params.get("engine")
    if raw is None or str(raw).strip() == "":
        raise ValueError("engine required")
    engine = str(raw).strip().lower()
    if engine not in VALID_ENGINES:
        raise ValueError(f"unknown engine: {raw}")
    return engine


class AdminService:
    """Single orchestration layer for admin mutations (Web + future remote ctl)."""

    def __init__(
        self,
        store: Store,
        *,
        public_base_url: str | None = None,
        settings: Settings | None = None,
        ccmgr: Any | None = None,
        codex: Any | None = None,
    ) -> None:
        self.store = store
        self.settings = settings or Settings()
        self.public_base_url = (public_base_url or "").rstrip("/") or None
        self.ccmgr = ccmgr
        # 两个引擎的 daemon 都要能被 admin 停掉。切认证模式时只停 cc-mgr 会把运行中的
        # codex daemon 留在旧凭证 / 旧 provider 配置上 —— 它们的 config.toml 与凭证锁
        # 是 spawn 时下发的，不停就不会重下发。
        self.codex = codex

    def _repair_marker(self, op: Operator, settings: Settings, *, inspect_roots: bool = True) -> tuple[Path, dict[str, Any]]:
        from awb_common.isolation import OS_TREE_REPAIR_VERSION

        name = hashlib.sha256(op.id.encode("utf-8")).hexdigest()
        path = Path(settings.data_dir) / "isolation-repairs" / f"{name}.json"
        roots = {}
        root = Path(op.personal_root)
        for name, directory in (("root", root), ("home", root / "home"),
                                ("state", root / "state"), ("workspaces", root / "workspaces")):
            if not inspect_roots:
                break
            try:
                info = directory.lstat()
            except FileNotFoundError:
                roots[name] = None
                continue
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError(f"repair directory missing or symlink: {directory}")
            roots[name] = [info.st_dev, info.st_ino]
        return path, {
            "roots": roots,
            "version": OS_TREE_REPAIR_VERSION, "operator_id": op.id,
            "personal_root": str(Path(op.personal_root).resolve()),
            "home": str(Path(op.home_dir or str(Path(op.personal_root) / "home")).resolve()),
            "unix_user": op.unix_user, "uid": op.unix_uid, "gid": op.unix_gid,
        }

    def operator_tree_repair_current(self, op: Operator, settings: Settings | None = None) -> bool:
        try:
            path, expected = self._repair_marker(op, settings or self.settings)
            if any(value is None for value in expected["roots"].values()):
                return False
            if path.is_symlink() or path.parent.is_symlink():
                return False
            info = path.stat()
            parent = path.parent.stat()
            if os.name == "posix" and (
                info.st_uid != REPAIR_MARKER_OWNER[0] or parent.st_uid != REPAIR_MARKER_OWNER[0]
                or info.st_mode & 0o077 or parent.st_mode & 0o077
            ):
                return False
            return json_codec.loads(path.read_text(encoding="utf-8")) == expected
        except (OSError, ValueError):
            return False

    def _invalidate_repair_marker(self, op: Operator, settings: Settings) -> None:
        path, _ = self._repair_marker(op, settings, inspect_roots=False)
        # Failure to revoke a completed marker must not leave repair trusted.
        if path.parent.is_symlink():
            raise ValueError("repair marker directory cannot be a symlink")
        path.unlink(missing_ok=True)

    def _record_repair_marker(self, op: Operator, settings: Settings) -> None:
        path, value = self._repair_marker(op, settings)
        if any(identity is None for identity in value["roots"].values()):
            raise ValueError("cannot record repair with missing fixed directories")
        directory = path.parent
        if directory.is_symlink():
            raise ValueError("repair marker directory cannot be a symlink")
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory.chmod(0o700)
        if os.name == "posix":
            os.chown(directory, *REPAIR_MARKER_OWNER, follow_symlinks=False)
        fd, temporary = tempfile.mkstemp(prefix=path.name, suffix=".tmp", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                if os.name == "posix":
                    os.fchown(stream.fileno(), *REPAIR_MARKER_OWNER)
                    os.fchmod(stream.fileno(), 0o600)
                json.dump(value, stream, sort_keys=True)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
            if os.name == "posix":
                directory_fd = os.open(directory, os.O_RDONLY)
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
        except BaseException:
            Path(temporary).unlink(missing_ok=True)
            path.unlink(missing_ok=True)
            raise

    def _repair_operator_tree(
        self,
        op: Operator,
        settings: Settings | None = None,
    ) -> None:
        repair_os_tree(
            op,
            settings or self.settings,
            workspace_paths=[Path(workspace.path) for workspace in self.store.list_workspaces(op)],
        )

    def ensure_default_workspace(self, op: Operator) -> dict[str, Any]:
        """Create workspace ``default`` if the operator does not already have one."""
        existing = self.store.get_workspace(op, "default")
        created = existing is None
        if existing is None:
            try:
                existing = self.store.create_workspace(op, "default")
            except ValueError:
                existing = self.store.get_workspace(op, "default")
                if existing is None:
                    raise
        path = Path(existing.path)
        info = registered_workspace_root_stat(op, path)
        if info is not None and op.unix_uid is not None and op.unix_gid is not None:
            from awb_common.ownership import chown_path_to_operator

            if created or (info.st_uid, info.st_gid) != (op.unix_uid, op.unix_gid):
                chown_path_to_operator(path, uid=op.unix_uid, gid=op.unix_gid, mode=0o755)
        return {
            "id": existing.id,
            "name": existing.name,
            "path": existing.path,
            "created_at": existing.created_at,
        }

    def _stop_operator_runtime(self, op: Operator) -> dict[str, Any]:
        """Stop both engines' daemons for the operator.

        Called on suspend/archive/delete so a deactivated operator cannot keep
        running turns (burning subscription quota).
        Codex gets the same treatment as cc-mgr: leaving its daemon alive here
        also leaves that operator's codex loopback proxy (gateway_proxy._codex_proxies)
        running, so it is torn down explicitly rather than relying on
        ``self.codex.stop_daemon`` alone.
        """
        stopped: dict[str, Any] = {
            "ccmgr_daemon": False,
            "codex_daemon": False,
        }
        for hook in OPERATOR_STOP_HOOKS:
            try:
                hook(op)
            except Exception:  # noqa: BLE001
                log.exception("operator stop hook failed for %s", op.id)
        if self.ccmgr is not None:
            try:
                stopped["ccmgr_daemon"] = self.ccmgr.stop_daemon(op.id)
            except Exception:  # noqa: BLE001
                stopped["ccmgr_daemon"] = False
        if self.codex is not None:
            try:
                stopped["codex_daemon"] = self.codex.stop_daemon(op.id)
            except Exception:  # noqa: BLE001
                stopped["codex_daemon"] = False
        try:
            from awb_common.engine.gateway_proxy import stop_codex_proxy_for_operator

            stop_codex_proxy_for_operator(op.id)
        except Exception:  # noqa: BLE001
            pass
        return stopped

    def create_operator(
        self,
        name: str,
        display_name: str | None = None,
        *,
        create_default_workspace: bool = True,
        unix_user: str | None = None,
        unix_uid: int | None = None,
        unix_gid: int | None = None,
        home_dir: str | None = None,
        credential_mode: str | None = None,
        create_unix_user: bool | None = None,
        auto_provision: bool = True,
        workspace_quota_bytes: int | None = None,
    ) -> dict[str, Any]:
        """Create an operator account fully ready for product use.

        Product contract:
          1. MySQL operators row
          2. personal_root + workspaces/
          3. Linux user (useradd) + uid/gid bound
          4. ensure_os_tree (home/.claude/tmp, workspaces, state → 0700 op-owned)
          5. default workspace ``default`` (op-owned)

        Fail closed when the POSIX identity or sandbox cannot be provisioned.
        """
        cred = (credential_mode or self.settings.credential_default_mode).strip().lower()
        if cred not in ("inherit", "operator_file", "operator_env"):
            cred = "inherit"
        if not is_posix():
            raise ValueError("isolation_not_posix: OS isolation requires a POSIX host")
        if create_unix_user is False:
            raise ValueError("isolation_user_required: OS user provisioning cannot be disabled")
        create_unix_user = True

        op_unix_user = unix_user
        op_home = home_dir
        op_uid = unix_uid
        op_gid = unix_gid
        created_unix = False
        provision: dict[str, Any] | None = None

        if create_unix_user:
            # Resolve / create Linux user BEFORE persisting so we never store a
            # half-bound identity without a real passwd entry.
            try:
                user, uid, gid = ensure_unix_user(
                    name,
                    prefix=self.settings.isolation_user_prefix,
                    unix_user=unix_user,
                    unix_uid=unix_uid,
                    reserved_uids=self.store.used_unix_uids(),
                    uid_min=self.settings.isolation_uid_min,
                    uid_max=self.settings.isolation_uid_max,
                )
            except Exception as e:  # noqa: BLE001
                code = getattr(e, "code", "isolation_useradd_failed")
                raise ValueError(f"{code}: {e}") from e
            op_unix_user, op_uid, op_gid = user, uid, gid
            if not op_home:
                # Prefer personal_root/home (not distro /home/<user>); tree is
                # owned via ensure_os_tree after the operators row exists.
                root_preview = (self.settings.operators_root / name.strip()).resolve()
                op_home = str(root_preview / "home")
            created_unix = True

        op = self.store.create_operator(
            name,
            display_name,
            unix_user=op_unix_user,
            unix_uid=op_uid,
            unix_gid=op_gid,
            home_dir=op_home,
            credential_mode=cred,
            created_unix=created_unix,
            workspace_quota_bytes=workspace_quota_bytes,
        )
        # Full OS tree + ownership right after create (not a separate admin click).
        if auto_provision and op.unix_user and op.unix_uid is not None:
            try:
                ws = self.ensure_default_workspace(op) if create_default_workspace else None
                self._invalidate_repair_marker(op, self.settings)
                self._repair_operator_tree(op)
                doctor = doctor_operator(op, self.settings, store=self.store)
                provision = {"ok": doctor.get("ok"), "doctor": doctor}
                if doctor.get("ok"):
                    self._record_repair_marker(op, self.settings)
                else:
                    # Soft note: account exists; caller sees doctor failures.
                    provision["warning"] = "os tree provisioned but doctor reported issues"
            except Exception as e:  # noqa: BLE001
                raise ValueError(
                    f"isolation_provision_failed: {e}"
                ) from e

        ws = self.ensure_default_workspace(op) if create_default_workspace else None

        # Refresh operator row in case ensure_os_tree / store updated paths.
        op = self.store.get_operator(op.id) or op
        out: dict[str, Any] = {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
            "created_at": op.created_at,
            "active": op.active,
            "default_workspace": ws,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "home_dir": op.home_dir,
            "credential_mode": op.credential_mode,
            "lifecycle": op.lifecycle,
            "created_unix": op.created_unix,
            "provisioned": bool(
                op.unix_user
                and op.unix_uid is not None
                and provision is not None
                and provision.get("ok")
            ),
        }
        if provision is not None:
            out["provision"] = provision
        return out

    def provision_operator(self, name_or_id: str, *, settings: Settings | None = None) -> dict[str, Any]:
        """Create/fix the operator OS tree (home/workspaces/state owners+modes).

        Prefer create_operator(auto_provision=True) for new accounts. This remains
        for re-fix / doctor-fix after host useradd or volume restore.
        When unix identity is missing but isolation is on, attempts useradd first.
        """
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        settings = settings or self.settings
        try:
            self._invalidate_repair_marker(op, settings)
        except (OSError, ValueError) as error:
            return {"ok": False, "code": "isolation_error", "error": str(error)}
        if not op.unix_user or op.unix_uid is None or op.unix_gid is None:
            try:
                user, uid, gid = ensure_unix_user(
                    op.name,
                    prefix=settings.isolation_user_prefix,
                    unix_user=op.unix_user,
                    unix_uid=op.unix_uid,
                    reserved_uids=self.store.used_unix_uids(exclude_operator_id=op.id),
                    uid_min=settings.isolation_uid_min,
                    uid_max=settings.isolation_uid_max,
                )
                home = op.home_dir or str(Path(op.personal_root).resolve() / "home")
                op = self.store.set_operator_os_binding(
                    op.id,
                    unix_user=user,
                    unix_uid=uid,
                    unix_gid=gid,
                    home_dir=home,
                    created_unix=True,
                ) or op
            except Exception as e:  # noqa: BLE001
                return {
                    "ok": False,
                    "code": getattr(e, "code", "isolation_useradd_failed"),
                    "error": str(e),
                }
        try:
            default_workspace = self.ensure_default_workspace(op)
            self._repair_operator_tree(op, settings)
            doctor = doctor_operator(op, settings, store=self.store)
            if doctor.get("ok"):
                self._record_repair_marker(op, settings)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "code": getattr(e, "code", "isolation_error"), "error": str(e)}
        return {
            "ok": doctor.get("ok"),
            "operator": op.name,
            "doctor": doctor,
            "default_workspace": default_workspace,
        }

    def operator_doctor(self, name_or_id: str, *, settings: Settings | None = None) -> dict[str, Any]:
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        return doctor_operator(op, settings or self.settings, store=self.store)

    def suspend_operator(self, name_or_id: str, *, reason: str = "") -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "suspended")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        stopped = self._stop_operator_runtime(op)
        return {"ok": True, "name": op.name, "lifecycle": op.lifecycle, "stopped": stopped}

    def resume_operator(self, name_or_id: str) -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "active")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        return {"ok": True, "name": op.name, "lifecycle": op.lifecycle}

    def archive_operator(self, name_or_id: str) -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "archived")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        stopped = self._stop_operator_runtime(op)
        return {
            "ok": True,
            "name": op.name,
            "lifecycle": op.lifecycle,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "stopped": stopped,
        }

    def delete_operator(self, name_or_id: str, *, keep_history: bool = False) -> dict[str, Any]:
        """物理删除账号：停 runtime → 删 DB 行（含 usage）→ 删 personal_root → userdel。

        ``keep_history`` 为真时历史用量 / 合规汇总留在本节点（账号迁走后清源节点用）。

        不可恢复。Web 端必须先二次确认并展示后果（工作区文件、会话与用量
        记录全部永久删除）。删除前先归档/导出需要保留的数据。
        """
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        stopped = self._stop_operator_runtime(op)
        deleted = self.store.delete_operator(op.id, keep_history=keep_history)
        # 磁盘树：失败不抛（DB 已删），结果里报告，管理员可手动清理。
        root = Path(op.personal_root).resolve()
        removed_root = False
        root_error = ""
        if root.exists():
            try:
                import shutil

                shutil.rmtree(root)
                removed_root = True
            except OSError as e:
                root_error = str(e)
        if getattr(op, "kind", None) == "ai":
            from awb_common.team_runtime import employee_published_root, employee_runtime_root

            for runtime in (employee_runtime_root(self.settings.data_dir, op.id),
                            employee_published_root(self.settings.data_dir, op.id)):
                if not runtime.exists():
                    continue
                try:
                    import shutil
                    shutil.rmtree(runtime)
                except OSError as error:
                    root_error = str(error)
        userdel_ok = False
        userdel_error = ""
        if op.unix_user:
            try:
                from awb_common.isolation import remove_unix_user

                userdel_ok = remove_unix_user(op.unix_user)
                if not userdel_ok:
                    userdel_error = f"userdel {op.unix_user} 失败（用户不存在或非 POSIX）"
            except Exception as e:  # noqa: BLE001
                userdel_error = f"userdel {op.unix_user} 失败: {e}"
        return {
            "ok": True,
            "name": op.name,
            "deleted_operator_id": op.id,
            "removed_personal_root": removed_root,
            "personal_root_error": root_error or None,
            "userdel_ok": userdel_ok,
            "userdel_error": userdel_error or None,
            "stopped": stopped,
        }

    def rebind_operator_unix(
        self,
        name_or_id: str,
        *,
        unix_uid: int | None = None,
    ) -> dict[str, Any]:
        """Give an operator a fresh unused uid, create the Linux user, chown tree."""
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        reserved = self.store.used_unix_uids(exclude_operator_id=op.id)
        target_uid = unix_uid
        if target_uid is None:
            target_uid = allocate_unix_uid(
                reserved=reserved,
                uid_min=self.settings.isolation_uid_min,
                uid_max=self.settings.isolation_uid_max,
            )
        try:
            user, uid, gid = ensure_unix_user(
                op.name,
                prefix=self.settings.isolation_user_prefix,
                unix_user=op.unix_user,
                unix_uid=int(target_uid),
                reserved_uids=reserved,
                uid_min=self.settings.isolation_uid_min,
                uid_max=self.settings.isolation_uid_max,
            )
        except Exception as e:  # noqa: BLE001
            return {
                "ok": False,
                "code": getattr(e, "code", "isolation_useradd_failed"),
                "error": str(e),
            }
        home = op.home_dir or str(Path(op.personal_root).resolve() / "home")
        updated = self.store.set_operator_os_binding(
            op.id,
            unix_user=user,
            unix_uid=uid,
            unix_gid=gid,
            home_dir=home,
            created_unix=True,
        )
        op = updated or op
        try:
            self._invalidate_repair_marker(op, self.settings)
            self._repair_operator_tree(op)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "code": getattr(e, "code", "isolation_error"), "error": str(e)}
        return {
            "ok": True,
            "name": op.name,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "previous_reserved": sorted(reserved),
        }

    def repair_duplicate_unix_uids(self) -> dict[str, Any]:
        """Keep the oldest binding per colliding uid; reallocate the rest."""
        by_uid: dict[int, list[Operator]] = {}
        for op in self.store.list_operators():
            if op.unix_uid is None:
                continue
            by_uid.setdefault(int(op.unix_uid), []).append(op)
        repaired: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []
        for uid, ops in sorted(by_uid.items()):
            if len(ops) < 2:
                continue
            ops.sort(key=lambda item: (item.created_at or "", item.name))
            keep = ops[0]
            for op in ops[1:]:
                res = self.rebind_operator_unix(op.id)
                item = {
                    "name": op.name,
                    "from_uid": uid,
                    "keep": keep.name,
                    "ok": bool(res.get("ok")),
                    "to_uid": res.get("unix_uid"),
                    "error": res.get("error"),
                }
                if res.get("ok"):
                    repaired.append(item)
                else:
                    errors.append(item)
        self.store.ensure_unix_uid_unique_index()
        return {
            "ok": not errors,
            "repaired": repaired,
            "errors": errors,
        }

    def reconcile_operator_unix_users(self) -> dict[str, Any]:
        """Provision every active operator after an execution-node restart."""
        provisioned: list[dict[str, Any]] = []
        skipped: list[str] = []
        errors: list[dict[str, Any]] = []
        if not is_posix():
            return {
                "ok": False,
                "provisioned": provisioned,
                "skipped": skipped,
                "errors": [{"code": "isolation_not_posix", "error": "POSIX host required"}],
            }
        for op in self.store.list_operators():
            if op.lifecycle == "archived":
                skipped.append(op.name)
                continue
            if self.operator_tree_repair_current(op):
                try:
                    ensure_os_tree(op, self.settings)
                    default_workspace = self.ensure_default_workspace(op)
                    result = {"ok": True, "default_workspace": default_workspace}
                    doctor = doctor_operator(op, self.settings, store=self.store)
                    result.update(ok=bool(doctor.get("ok")), doctor=doctor)
                    if not result["ok"]:
                        self._invalidate_repair_marker(op, self.settings)
                except Exception as error:  # noqa: BLE001
                    result = {"ok": False, "code": getattr(error, "code", "isolation_error"), "error": str(error)}
            else:
                result = self.provision_operator(op.id)
            if not result.get("ok") and result.get("code") == "isolation_unix_user_missing":
                rebound = self.rebind_operator_unix(op.id)
                if rebound.get("ok"):
                    result = self.provision_operator(op.id)
                    result["rebound"] = rebound
                else:
                    result = rebound
            if not result.get("ok"):
                errors.append(
                    {
                        "name": op.name,
                        "code": result.get("code") or "isolation_error",
                        "error": result.get("error") or result.get("doctor"),
                    }
                )
                continue
            refreshed = self.store.get_operator(op.id) or op
            provisioned.append(
                {
                    "name": refreshed.name,
                    "unix_user": refreshed.unix_user,
                    "unix_uid": refreshed.unix_uid,
                }
            )
        return {
            "ok": not errors,
            "provisioned": provisioned,
            "skipped": skipped,
            "errors": errors,
        }

    def list_operators(self) -> list[dict[str, Any]]:
        return self.store.operator_counts()

    def list_operator_quotas(self) -> dict[str, Any]:
        """本节点全部账号的 5 小时额度与本档用量。管理端额度总表用。

        每个账号的窗口起点各不相同（跟各自的订阅档，或者各自的首次使用时刻），所以
        窗口是按行的，没有全表共用的那个重置点。
        """
        from awb_common.admin import platform_settings as platset
        from awb_common.quota import token as token_quota_mod

        rows = []
        for op in self.store.list_operators():
            limit = token_quota_mod.resolved_limit(op)
            status = token_quota_mod.status(op, self.store)
            rows.append(
                {
                    "id": op.id,
                    "name": op.name,
                    "lifecycle": op.lifecycle or "active",
                    "kind": op.kind,
                    "token_quota_5h": op.token_quota_5h,
                    "token_quota_limit": limit,
                    "token_quota_used": status["used"],
                    "token_quota_used_percent": status["utilization"],
                    "token_quota_window_start": status["windowStart"],
                    "token_quota_resets_at": status["resetsAt"],
                }
            )
        return {
            "operators": rows,
            "default_limit": platset.token_quota_5h(),
        }

    def get_operator(self, name_or_id: str) -> dict[str, Any] | None:
        from awb_common.quota import disk as quota_mod

        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return None
        workspaces = [
            {
                "id": w.id,
                "name": w.name,
                "path": w.path,
                "created_at": w.created_at,
                "usage_bytes": quota_mod.cached_usage(w.path) if w.path else 0,
            }
            for w in self.store.list_workspaces(op)
        ]
        sessions = self.store.list_sessions(op)
        doctor = doctor_operator(op, self.settings, store=self.store)

        quota = quota_mod.quota_status(op, self.settings)
        from awb_common.quota import token as token_quota_mod

        tokens = token_quota_mod.status(op, self.store)
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
            "created_at": op.created_at,
            "active": op.active,
            "lifecycle": op.lifecycle,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "home_dir": op.home_dir,
            "credential_mode": op.credential_mode,
            "workspace_quota_bytes": op.workspace_quota_bytes,
            "workspace_quota_enabled": quota["workspace_quota_enabled"],
            "workspace_quota_limit": quota["workspace_quota_limit"],
            "workspace_usage_bytes": quota["workspace_usage_bytes"],
            "workspace_quota_used_percent": quota["workspace_quota_used_percent"],
            "token_quota_5h": op.token_quota_5h,
            "token_quota_limit": tokens["limit"],
            "token_quota_used": tokens["used"],
            "token_quota_used_percent": tokens["utilization"],
            "token_quota_resets_at": tokens["resetsAt"],
            "doctor": doctor,
            "workspaces": workspaces,
            "sessions": sessions[:50],
        }

    def update_operator(
        self,
        name_or_id: str,
        *,
        display_name: str | None = None,
        workspace_quota_bytes: int | None | object = UNCHANGED,
        token_quota_5h: int | None | object = UNCHANGED,
    ) -> dict[str, Any] | None:
        if workspace_quota_bytes is not UNCHANGED and workspace_quota_bytes is not None:
            from awb_common.admin.platform_settings import WORKSPACE_QUOTA_BYTES_MAX

            n = int(workspace_quota_bytes)
            if n < 0 or n > WORKSPACE_QUOTA_BYTES_MAX:
                raise ValueError(f"workspace_quota_bytes must be 0-{WORKSPACE_QUOTA_BYTES_MAX}")
            workspace_quota_bytes = n
        if token_quota_5h is not UNCHANGED and token_quota_5h is not None:
            from awb_common.admin.platform_settings import TOKEN_QUOTA_MAX

            n = int(token_quota_5h)
            if n < 0 or n > TOKEN_QUOTA_MAX:
                raise ValueError(f"token_quota_5h must be 0-{TOKEN_QUOTA_MAX}")
            token_quota_5h = n
        op = self.store.update_operator(
            name_or_id,
            display_name=display_name,
            workspace_quota_bytes=workspace_quota_bytes,
            token_quota_5h=token_quota_5h,
        )
        if not op:
            return None
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "active": op.active,
            "workspace_quota_bytes": op.workspace_quota_bytes,
            "token_quota_5h": op.token_quota_5h,
        }

    def set_active(self, name_or_id: str, active: bool) -> dict[str, Any] | None:
        op = self.store.set_operator_active(name_or_id, active)
        if not op:
            return None
        return {"name": op.name, "active": op.active}

    def operator_usage(
        self, operator_name: str, *, days: int = 30
    ) -> dict[str, Any] | None:
        return self.store.operator_usage(operator_name, days=days)

    def usage_overview(
        self, *, days: int = 30, start_date: str | None = None, end_date: str | None = None
    ) -> dict[str, Any]:
        return self.store.usage_overview(
            days=days, start_date=start_date, end_date=end_date
        )

    def public_base_url_info(self) -> dict[str, Any]:
        from awb_common.admin import platform_settings as platset

        return {
            "public_base_url": platset.public_base_url() or self.public_base_url or "http://127.0.0.1:8788",
        }

    def create_workspace(self, operator_name: str, name: str) -> dict[str, Any]:
        op = self.store.get_operator_by_name(operator_name)
        if not op:
            raise ValueError(f"unknown operator: {operator_name}")
        w = self.store.create_workspace(op, name)
        return {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at, "operator": op.name}

    def stats(self) -> dict[str, Any]:
        return self.store.admin_stats()

    # ------------------------------------------------------------------ #
    # Platform engine auth (gateway | claude_subscription)
    # ------------------------------------------------------------------ #

    def engine_auth_get(self) -> dict[str, Any]:
        from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, VALID_ENGINES, engine_auth
        from awb_common.engine import models as modelsmod

        # 每个引擎各一份状态与目录摘要；管理端要能同时看到两个引擎各自的模式。
        engines: dict[str, Any] = {}
        for engine in VALID_ENGINES:
            try:
                st = engine_auth.status(engine)
                entry = st.to_public()
            except Exception as e:  # noqa: BLE001
                entry = {"mode": engine_auth.get_mode(engine), "error": str(e)}
            try:
                catalog = modelsmod.list_models(engine=engine)
                entry["catalog"] = {
                    "source": catalog.get("source"),
                    "auth_mode": catalog.get("auth_mode"),
                    "default_model": catalog.get("default_model"),
                    "model_count": len(catalog.get("models") or []),
                    "model_ids": [m.get("id") for m in (catalog.get("models") or [])[:20]],
                    "error": catalog.get("error"),
                }
            except Exception as e:  # noqa: BLE001
                entry["catalog"] = {"error": str(e)}
            engines[engine] = entry
        # 顶层保留 Claude 那份（既有调用方读的是扁平结构）。
        out = dict(engines[ENGINE_CLAUDE])
        out["engines"] = engines
        return out

    def engine_auth_set(self, mode: str, *, engine: str) -> dict[str, Any]:
        """切一个引擎的认证模式。

        只动这个引擎：Claude 走订阅、Codex 走网关要能同时成立，所以停哪个引擎的
        daemon、重建哪条 proxy 都由 ``engine`` 决定，不再按「平台级单开关」处理。
        """
        from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, engine_auth
        from awb_common.engine import gateway_proxy as gp
        from awb_common.isolation import get_gateway_proxy, set_gateway_proxy

        if engine not in (ENGINE_CLAUDE, ENGINE_CODEX):
            raise ValueError(f"unknown engine: {engine}")
        target = engine
        prev = engine_auth.get_mode(target)
        new_mode = engine_auth.set_mode(mode, engine=target, actor="admin")
        if prev != new_mode:
            from awb_common.engine import models as modelsmod

            modelsmod.invalidate_model_catalogs()
        restarted = 0
        codex_restarted = 0
        if prev != new_mode and target == ENGINE_CLAUDE:
            # Claude 侧换模式：停 cc-mgr daemon。
            if self.ccmgr is not None:
                try:
                    restarted = int(self.ccmgr.stop_all() or 0)
                except Exception:  # noqa: BLE001
                    restarted = 0
        if prev != new_mode and target == ENGINE_CODEX:
            # codex daemon 同样要停。出口钉死的 -c 参数、网关 proxy 地址与订阅的
            # 托管登录都是 spawn 时下发的，不停的话切完模式仍按旧模式出字。
            if self.codex is not None:
                try:
                    codex_restarted = int(self.codex.stop_all() or 0)
                except Exception:  # noqa: BLE001
                    codex_restarted = 0
        proxy_note = "unchanged"
        if prev != new_mode and getattr(self.settings, "isolation_gateway_proxy", True):
            if target == ENGINE_CLAUDE:
                # Claude：订阅是 native OAuth（没有本地 proxy），网关留一份 key
                # proxy 让 operator 子进程拿不到真 ANTHROPIC_API_KEY。
                old = get_gateway_proxy()
                if old is not None:
                    try:
                        old.stop()
                    except Exception:  # noqa: BLE001
                        pass
                set_gateway_proxy(None)
                if new_mode == engine_auth.MODE_SUBSCRIPTION:
                    proxy_note = "subscription_direct_oauth"
                else:
                    bind_host = getattr(self.settings, "isolation_gateway_proxy_host", "127.0.0.1")
                    bind_port = int(getattr(self.settings, "isolation_gateway_proxy_port", 0) or 0)
                    new_proxy = None
                    try:
                        new_proxy = gp.start_from_env(bind_host=bind_host, bind_port=bind_port)
                    except Exception as e:  # noqa: BLE001
                        proxy_note = f"proxy_restart_failed:{e}"
                        new_proxy = None
                    set_gateway_proxy(new_proxy)
                    if new_proxy is not None:
                        proxy_note = f"proxy={new_proxy.purpose}:{new_proxy.listen_url}"
                    elif proxy_note == "unchanged":
                        proxy_note = "proxy_unavailable"
            else:
                # Codex：proxy 是 per-operator 懒创建的。换模式必须清掉缓存，否则
                # ensure_codex_proxy_for_operator 会把旧 proxy 对象原样命中返回，
                # 会话继续指向失效的出口。
                try:
                    gp.stop_all_codex_proxies()
                except Exception:  # noqa: BLE001
                    pass
                proxy_note = (
                    "subscription_direct_chatgpt"
                    if new_mode == engine_auth.MODE_SUBSCRIPTION
                    else "gateway_proxies_cleared"
                )
        st = engine_auth.status(target)
        out = st.to_public()
        out["engine"] = target
        out["daemons_stopped"] = restarted
        out["codex_daemons_stopped"] = codex_restarted
        out["proxy"] = proxy_note
        out["note"] = (
            "engine daemons stopped; next operator activity will respawn with the new auth mode"
            if restarted or codex_restarted
            else "mode updated"
        )
        return out

    def claude_auth_update(self, oauth: Any) -> dict[str, Any]:
        from awb_common.engine import ENGINE_CLAUDE, engine_auth

        engine_auth.save_oauth(oauth, actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode(ENGINE_CLAUDE) == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        st = engine_auth.status(ENGINE_CLAUDE)
        out = st.to_public()
        out["daemons_stopped"] = restarted
        return out

    def claude_auth_sync_host(self) -> dict[str, Any]:
        """Copy Claude login from the Node process filesystem into the platform store."""
        from awb_common.engine import ENGINE_CLAUDE, engine_auth
        from awb_common.isolation import get_gateway_proxy, set_gateway_proxy

        meta = engine_auth.sync_from_host_login(actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode(ENGINE_CLAUDE) == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        # Subscription never uses the local auth proxy. If a leftover
        # subscription/gateway proxy is still registered, drop it so children
        # spawn with native CLAUDE_CODE_OAUTH_TOKEN instead of dummy BASE_URL.
        if engine_auth.get_mode(ENGINE_CLAUDE) == engine_auth.MODE_SUBSCRIPTION:
            cur = get_gateway_proxy()
            if cur is not None:
                try:
                    cur.stop()
                except Exception:  # noqa: BLE001
                    pass
                set_gateway_proxy(None)
        st = engine_auth.status(ENGINE_CLAUDE)
        out = st.to_public()
        out["daemons_stopped"] = restarted
        out["synced"] = meta
        return out

    def claude_auth_clear(self) -> dict[str, Any]:
        from awb_common.engine import ENGINE_CLAUDE, engine_auth

        engine_auth.clear_oauth(actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode(ENGINE_CLAUDE) == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        st = engine_auth.status(ENGINE_CLAUDE)
        out = st.to_public()
        out["daemons_stopped"] = restarted
        return out

    def claude_auth_verify(self) -> dict[str, Any]:
        """Best-effort credential check (no secret echo)."""
        from awb_common.engine import ENGINE_CLAUDE, engine_auth

        st = engine_auth.status(ENGINE_CLAUDE)
        result: dict[str, Any] = st.to_public()
        if st.mode == engine_auth.MODE_GATEWAY:
            result["verify"] = {
                "ok": st.ready,
                "kind": "gateway_env",
                "detail": "gateway base+key present" if st.ready else st.error,
            }
            return result
        oauth = engine_auth.load_oauth(refresh_if_needed=True)
        if not oauth:
            result["verify"] = {
                "ok": False,
                "kind": "subscription",
                "detail": "no credentials",
            }
            return result
        # Presence + optional refresh is enough for phase-1 verify.
        result["verify"] = {
            "ok": True,
            "kind": "subscription",
            "detail": "credentials loaded"
            + (" (refresh available)" if oauth.get("refreshToken") else " (access only)"),
            "token_fingerprint": engine_auth.public_subscription_meta(oauth).get(
                "token_fingerprint"
            ),
        }
        return result

    # ------------------------------------------------------------------ #
    # Codex subscription credential (mounted host ``codex login``)
    # ------------------------------------------------------------------ #

    def codex_auth_status(self) -> dict[str, Any]:
        from awb_common.engine import ENGINE_CODEX, engine_auth

        return engine_auth.status(ENGINE_CODEX).to_public()

    def _stop_codex_if_subscription(self) -> int:
        from awb_common.engine import ENGINE_CODEX, engine_auth

        if self.codex is None or engine_auth.get_mode(ENGINE_CODEX) != engine_auth.MODE_SUBSCRIPTION:
            return 0
        try:
            return int(self.codex.stop_all() or 0)
        except Exception:  # noqa: BLE001
            return 0

    def codex_auth_sync_host(self) -> dict[str, Any]:
        """Re-read the mounted login; in subscription mode restart codex daemons so
        the next session logs in with it (a live daemon keeps its old account)."""
        from awb_common.engine import codex_auth

        login = codex_auth.read_login()
        if login is None:
            raise ValueError(
                f"节点上没有 Codex 登录：{codex_auth.auth_json_path()}。"
                "请在物理机执行 codex login，并把整个 ~/.codex 目录读写挂进容器。"
            )
        out = self.codex_auth_status()
        out["daemons_stopped"] = self._stop_codex_if_subscription()
        out["synced"] = codex_auth.public_subscription_meta(login)
        return out

    def codex_auth_verify(self) -> dict[str, Any]:
        from awb_common.engine import codex_auth

        out = self.codex_auth_status()
        out["verify"] = codex_auth.verify()
        return out

    def codex_auth_clear(self) -> dict[str, Any]:
        from awb_common.engine import codex_auth

        codex_auth.clear()
        out = self.codex_auth_status()
        out["daemons_stopped"] = self._stop_codex_if_subscription()
        return out

    # ------------------------------------------------------------------ #
    # Platform settings (public URL / gateway / model / policy)
    # ------------------------------------------------------------------ #

    def _restart_gateway_proxy(self, *, engines: set[str] | None = None) -> str:
        from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, engine_auth
        from awb_common.engine import gateway_proxy as gp
        from awb_common.isolation import get_gateway_proxy, set_gateway_proxy

        targets = {ENGINE_CLAUDE, ENGINE_CODEX} if engines is None else set(engines)
        if not getattr(self.settings, "isolation_gateway_proxy", True):
            return "proxy_disabled"
        notes: list[str] = []
        if ENGINE_CLAUDE in targets:
            # Claude：网关 mode 才需要那份把真 key 挡在 operator 之外的 proxy。
            old = get_gateway_proxy()
            if old is not None:
                try:
                    old.stop()
                except Exception:  # noqa: BLE001
                    pass
                set_gateway_proxy(None)
            if engine_auth.get_mode(ENGINE_CLAUDE) == engine_auth.MODE_SUBSCRIPTION:
                notes.append("claude_subscription_direct_oauth")
            else:
                bind_host = getattr(self.settings, "isolation_gateway_proxy_host", "127.0.0.1")
                bind_port = int(getattr(self.settings, "isolation_gateway_proxy_port", 0) or 0)
                try:
                    new_proxy = gp.start_from_env(bind_host=bind_host, bind_port=bind_port)
                except Exception as e:  # noqa: BLE001
                    set_gateway_proxy(None)
                    notes.append(f"claude_proxy_restart_failed:{e}")
                else:
                    set_gateway_proxy(new_proxy)
                    notes.append(
                        f"claude_proxy={new_proxy.purpose}:{new_proxy.listen_url}"
                        if new_proxy is not None
                        else "claude_proxy_unavailable"
                    )
        if ENGINE_CODEX in targets:
            # Codex：per-operator 的出口 proxy 指向旧 gateway base/key，gateway 模式下
            # 全部停掉，下次 daemon spawn 时按当前配置懒创建。订阅模式下本来就不该有。
            if engine_auth.get_mode(ENGINE_CODEX) == engine_auth.MODE_SUBSCRIPTION:
                try:
                    gp.stop_all_codex_proxies()
                except Exception:  # noqa: BLE001
                    pass
                notes.append("codex_subscription_direct_chatgpt")
            else:
                try:
                    stopped = int(gp.stop_all_codex_proxies() or 0)
                except Exception:  # noqa: BLE001
                    stopped = 0
                notes.append(f"codex_proxies_cleared:{stopped}")
        return " ".join(notes) or "unchanged"

    def _stop_gateway_daemons(self, *, engines: set[str] | None = None) -> int:
        """网关配置变化只重建对应网关引擎的进程，另一引擎与订阅任务继续运行。"""
        from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, engine_auth

        targets = {ENGINE_CLAUDE, ENGINE_CODEX} if engines is None else set(engines)
        stopped = 0
        for engine, host in ((ENGINE_CLAUDE, self.ccmgr), (ENGINE_CODEX, self.codex)):
            if engine not in targets:
                continue
            if host is None or engine_auth.get_mode(engine) != engine_auth.MODE_GATEWAY:
                continue
            log.info("stopping engine daemons engine=%s reason=gateway_config_changed", engine)
            try:
                stopped += int(host.stop_all() or 0)
            except Exception:  # noqa: BLE001
                log.exception("gateway config daemon stop failed engine=%s", engine)
        return stopped

    def _probe_gateway(self, *, engine: str = "claude", force_refresh: bool = False) -> dict[str, Any]:
        from awb_common.engine import models as modelsmod

        models, err = modelsmod._fetch_gateway_models(engine, force_refresh=force_refresh)
        return {
            "ok": bool(models) and not err,
            "model_count": len(models or []),
            "model_ids": [m.get("id") for m in (models or [])[:20]],
            "error": err,
        }

    def model_catalog_refresh(self, *, engine: str = "claude") -> dict[str, Any]:
        from awb_common.engine import models as modelsmod

        catalog = modelsmod.list_models(force_refresh=True, engine=engine)
        source = str(catalog.get("source") or "")
        return {
            "catalog": catalog,
            "auth_mode": catalog.get("auth_mode"),
            "source": source,
            "stale": "stale" in source,
            "error": catalog.get("error"),
        }

    def model_connection_test(self, model_id: str, *, engine: str = "claude") -> dict[str, Any]:
        """按引擎走各自的协议：Claude 打 Messages，Codex 打 Responses。

        两个引擎说不同协议，用 Messages 探一个 Codex 模型会得出与真实使用不符的
        结论（反之亦然）。
        """
        from awb_common.engine import ENGINE_CODEX
        from awb_common.engine import model_connection_test as mct

        if engine == ENGINE_CODEX:
            return mct.test_codex_model_responses(model_id)
        return mct.test_model_connection(model_id)

    def effort_probe(self, models: list[str] | None = None, *, engine: str = "claude") -> dict[str, Any]:
        """探这一批模型在该引擎下真实支持的档位，**只返回结果不落库**。

        落库交给控制面：控制面把结果并进 runtime.config 再推给所有节点，保证多节点
        档位一致。节点自己写一份会被下一次控制面下发覆盖，反而制造两边不一致的窗口。

        **订阅模式拒绝探测**：探测打的是网关（``gateway_base`` + 网关 key），订阅模式的
        模型跑在 ``api.anthropic.com`` 上，拿网关去探它们探的不是同一个上游；订阅模式的
        档位权威数据是官方目录自报的 ``capabilities``，探测只会拿错的答案盖掉它。
        """
        from awb_common.engine import ENGINE_CODEX, engine_auth, models as modelsmod
        from awb_common.engine import effort_probe as ep

        eng = ENGINE_CODEX if engine == ENGINE_CODEX else "claude"
        if engine_auth.get_mode(eng) == engine_auth.MODE_SUBSCRIPTION:
            raise ValueError(
                f"{eng} is in subscription mode: reasoning effort is authoritative from the "
                "official catalog, not gateway probing"
            )

        # 并发探几个模型；每个模型内部各档再并发（见 effort_probe.PROBE_LEVEL_WORKERS）。
        # 上限压着，别把网关打爆——实测并发过高时网关会大片超时。
        probe_model_workers = 2

        targets = [str(m).strip() for m in (models or []) if str(m or "").strip()]
        if not targets:
            catalog = modelsmod.list_models(engine=eng)
            targets = [str(m.get("id") or "").strip() for m in (catalog.get("models") or [])]
            targets = [mid for mid in targets if mid]
        results: dict[str, dict[str, Any]] = {}
        failures: list[dict[str, Any]] = []

        def run_one(mid: str) -> dict[str, Any]:
            return ep.probe_model_efforts(mid, engine=eng)

        # 模型之间同样并发：慢上游上串行探十几个模型会超过控制面 RPC 的超时。
        from concurrent.futures import ThreadPoolExecutor

        workers = min(probe_model_workers, len(targets)) or 1
        with ThreadPoolExecutor(max_workers=workers) as pool:
            outcomes = list(pool.map(run_one, targets))
        for outcome in outcomes:
            mid = str(outcome.get("model_id") or "").strip()
            if outcome.get("ok") and mid:
                results[mid] = {
                    "efforts": outcome.get("efforts") or [],
                    "default_effort": outcome.get("default_effort"),
                    "method": outcome.get("method"),
                    "confidence": outcome.get("confidence"),
                    # 探测方法学版本：读侧据此丢弃旧版本算出来的结论。
                    "probe_version": outcome.get("probe_version"),
                    "protocol": outcome.get("protocol"),
                    # 档位集合与「引擎原生通道认不认 effort」分开存：前者是真的档位，后者
                    # 是「该引擎经这条网关发送时 effort 会不会生效」。管理端两者都要展示。
                    "native_protocol": outcome.get("native_protocol"),
                    "native_effort_effective": outcome.get("native_effort_effective"),
                    # 这次减法用的基线与被上游拒掉的档：管理端据此说清「哪些档是基线里
                    # 本来就有的、哪些被拿掉了」，也能分辨「没拒任何档 = 无模型级证据」。
                    "baseline_efforts": outcome.get("baseline_efforts"),
                    "baseline_source": outcome.get("baseline_source"),
                    "rejected": outcome.get("rejected"),
                    "channel_note": outcome.get("channel_note"),
                    "detail": outcome.get("detail"),
                    "probed_at": outcome.get("probed_at"),
                }
            else:
                failures.append(outcome)
        return {
            "engine": eng,
            "probed": len(results),
            "failed": len(failures),
            "results": results,
            "failures": failures,
        }

    def effort_probe_clear(self, *, engine: str = "claude") -> dict[str, Any]:
        """清掉某引擎的探测结果，档位回落到网关上报 / 启发式。"""
        from awb_common.admin import platform_settings as platset
        from awb_common.engine import ENGINE_CODEX, models as modelsmod

        eng = ENGINE_CODEX if engine == ENGINE_CODEX else "claude"
        platset.clear_effort_probes(engine=eng, actor="admin")
        modelsmod.invalidate_gateway_models_cache()
        return {"engine": eng, "cleared": True}

    def platform_settings_get(self, *, refresh_subscription: bool = False) -> dict[str, Any]:
        from awb_common.engine import ENGINE_CLAUDE, VALID_ENGINES, engine_auth
        from awb_common.engine import models as modelsmod
        from awb_common.admin import platform_settings as platset

        out = platset.snapshot()
        # 两个引擎各自的模式与状态；顶层 engine 保留 Claude 那份（既有调用方读它）。
        engines: dict[str, Any] = {}
        for engine in VALID_ENGINES:
            try:
                engines[engine] = engine_auth.status(engine).to_public()
            except Exception as e:  # noqa: BLE001
                engines[engine] = {"mode": engine_auth.get_mode(engine), "error": str(e)}
        st = engine_auth.status(ENGINE_CLAUDE)
        out["engine"] = st.to_public()
        out["engines"] = engines
        try:
            catalog = modelsmod.list_models(engine=ENGINE_CLAUDE)
            out["catalog"] = {
                "source": catalog.get("source"),
                "auth_mode": catalog.get("auth_mode"),
                "default_model": catalog.get("default_model"),
                "model_count": len(catalog.get("models") or []),
                "model_ids": [m.get("id") for m in (catalog.get("models") or [])[:40]],
                "models": catalog.get("models") or [],
                "error": catalog.get("error"),
            }
        except Exception as e:  # noqa: BLE001
            out["catalog"] = {"error": str(e), "models": [], "model_ids": []}
        try:
            codex_catalog = modelsmod.list_models(engine="codex")
            out["codex_catalog"] = {
                "source": codex_catalog.get("source"),
                "auth_mode": codex_catalog.get("auth_mode"),
                "default_model": codex_catalog.get("default_model"),
                "model_count": len(codex_catalog.get("models") or []),
                "model_ids": [m.get("id") for m in (codex_catalog.get("models") or [])[:40]],
                "models": codex_catalog.get("models") or [],
                "error": codex_catalog.get("error"),
            }
        except Exception as e:  # noqa: BLE001
            out["codex_catalog"] = {"error": str(e), "models": [], "model_ids": []}
        if st.mode == engine_auth.MODE_SUBSCRIPTION:
            try:
                out["subscription_catalog"] = engine_auth.subscription_catalog_meta(
                    force_refresh=refresh_subscription
                )
            except Exception as e:  # noqa: BLE001
                out["subscription_catalog"] = {"error": str(e), "models": [], "model_ids": []}
        return out

    def platform_settings_set(self, patch: dict[str, Any]) -> dict[str, Any]:
        from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, models as modelsmod
        from awb_common.admin import platform_settings as platset

        changed = platset.apply_patch(patch or {}, actor="admin")
        platset.apply_to_environ()
        platset.apply_live(settings=self.settings, admin=self)

        touched_engines: set[str] = set()
        if any(k in changed for k in ("gateway_base_url", "gateway_api_key")):
            touched_engines.add(ENGINE_CLAUDE)
        if any(k in changed for k in ("codex_gateway_base_url", "codex_gateway_api_key")):
            touched_engines.add(ENGINE_CODEX)
        proxy_note = "unchanged"
        if touched_engines:
            proxy_note = self._restart_gateway_proxy(engines=touched_engines)
        restarted = 0
        if touched_engines:
            restarted = self._stop_gateway_daemons(engines=touched_engines)

        probe = None
        if touched_engines or "model_overrides" in changed:
            if "model_overrides" in changed:
                modelsmod.invalidate_gateway_models_cache()
            else:
                for eng in touched_engines:
                    modelsmod.invalidate_gateway_models_cache(engine=eng)
            if touched_engines:
                probe_engine = ENGINE_CLAUDE if ENGINE_CLAUDE in touched_engines else ENGINE_CODEX
                probe = self._probe_gateway(engine=probe_engine, force_refresh=True)
        out = self.platform_settings_get()
        out["changed"] = changed
        out["daemons_stopped"] = restarted
        out["proxy"] = proxy_note
        out["probe"] = probe
        bits = []
        if changed:
            bits.append("已保存 " + "、".join(changed))
        else:
            bits.append("没有需要写入的字段")
        if restarted:
            bits.append(f"已停 {restarted} 个引擎进程")
        probe = out.get("probe")
        if isinstance(probe, dict):
            if probe.get("ok"):
                bits.append(f"网关探测成功（{probe.get('model_count') or 0} 个模型）")
            elif probe.get("error"):
                bits.append(f"网关探测失败：{probe.get('error')}")
        out["note"] = " · ".join(bits)
        return out

    def model_overrides_get(self, params: dict[str, Any] | None = None) -> dict[str, Any]:
        from awb_common.admin import platform_settings as platset

        out = self.platform_settings_get()
        out["model_overrides"] = {
            engine: platset.model_overrides(engine) for engine in VALID_ENGINES
        }
        return out

    def model_override_set(self, params: dict[str, Any]) -> dict[str, Any]:
        from awb_common.admin import platform_settings as platset

        model_id = str(params.get("model_id") or params.get("id") or "").strip()
        if not model_id:
            raise ValueError("model_id required")
        engine = _engine_from_params(params)
        ctx_raw = params.get("context_window")
        context_window = None
        if ctx_raw is not None and str(ctx_raw).strip() != "":
            try:
                context_window = int(ctx_raw)
            except (TypeError, ValueError) as e:
                raise ValueError("context_window must be an int") from e
        display_name = params.get("display_name")
        display_name = str(display_name).strip() if display_name is not None else ""
        # 自定义档位（可选）。空列表 = 清掉自定义，回落上报 / 探测 / 猜测。
        efforts_raw = params.get("efforts")
        efforts: list[str] | None = None
        if efforts_raw is not None:
            if not isinstance(efforts_raw, list) or not all(
                isinstance(e, str) and e.strip() for e in efforts_raw
            ):
                raise ValueError("efforts must be a list of effort ids")
            efforts = [e.strip() for e in efforts_raw]
        if context_window is None and not display_name and efforts is None:
            raise ValueError("context_window / display_name / efforts required")
        platset.set_model_override(
            model_id,
            engine=engine,
            context_window=context_window,
            display_name=display_name or None,
            efforts=efforts,
            actor="admin",
        )
        from awb_common.engine import models as modelsmod

        modelsmod.invalidate_gateway_models_cache()
        out = self.platform_settings_get()
        out["model_overrides"] = {
            eng: platset.model_overrides(eng) for eng in VALID_ENGINES
        }
        out["note"] = f"已保存模型 {engine}/{model_id}"
        return out

    def model_override_delete(self, params: dict[str, Any]) -> dict[str, Any]:
        from awb_common.admin import platform_settings as platset

        model_id = str(params.get("model_id") or params.get("id") or "").strip()
        if not model_id:
            raise ValueError("model_id required")
        engine = _engine_from_params(params)
        removed = platset.delete_model_override(model_id, engine=engine, actor="admin")
        from awb_common.engine import models as modelsmod

        modelsmod.invalidate_gateway_models_cache()
        out = self.platform_settings_get()
        out["model_overrides"] = {
            eng: platset.model_overrides(eng) for eng in VALID_ENGINES
        }
        out["note"] = (
            f"已删除模型 {engine}/{model_id} 的手动配置"
            if removed
            else f"模型 {engine}/{model_id} 无手动配置"
        )
        return out
