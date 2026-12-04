"""统一窗口配置的控制面持久化、下发白名单与节点读写契约。"""
from types import SimpleNamespace

import pytest

from awb_common.admin import platform_settings as ps
from awb_common.node_ops import NodeOperations
from awb_cp.service import ControlPlaneError, ControlPlaneService
from test_control_plane import sqlite_control_store
from test_token_quota import _FakeSettingStore


@pytest.fixture
def service():
    store = sqlite_control_store()
    yield ControlPlaneService(store, None, SimpleNamespace(public_base_url="", workspace_quota_enabled=False, workspace_quota_bytes=0))
    store.engine.dispose()


def test_schedule_defaults_and_runtime_roundtrip(service):
    snapshot = service.runtime_config()
    assert snapshot["settings"]["token_quota_day_start"] == "09:00"
    assert snapshot["settings"]["token_quota_timezone"] == "Asia/Shanghai"
    saved = service.update_runtime_settings({"token_quota_day_start": "08:30", "token_quota_timezone": "UTC"})
    fields = NodeOperations.filter_runtime_settings(saved["settings"])
    assert fields["token_quota_day_start"] == "08:30"
    assert fields["token_quota_timezone"] == "UTC"
    ps.configure(store=_FakeSettingStore())
    try:
        ps.apply_patch({k: fields[k] for k in ("token_quota_day_start", "token_quota_timezone")})
        assert ps.token_quota_schedule() == ("08:30", "UTC")
        assert ps.snapshot()["token_quota"]["day_start"] == "08:30"
    finally:
        ps.configure(store=None)


@pytest.mark.parametrize("patch", [
    {"token_quota_day_start": value} for value in (None, "", "9:00", "24:00", "09:60", "09:00:00", 9, True)
] + [
    {"token_quota_timezone": value} for value in (None, "", "Invalid/Zone", "x" * 65, "/etc/passwd", 8)
])
def test_invalid_schedule_is_rejected_before_persisting(service, patch):
    before = service.runtime_config()
    with pytest.raises(ControlPlaneError):
        service.update_runtime_settings(patch)
    assert service.runtime_config() == before
    fake = _FakeSettingStore()
    ps.configure(store=fake)
    try:
        with pytest.raises(ValueError):
            ps.apply_patch(patch)
        assert fake.set_calls == 0
    finally:
        ps.configure(store=None)


def test_stored_runtime_config_gets_schedule_defaults_once(service):
    saved = service.runtime_config()
    saved["settings"].pop("token_quota_day_start")
    saved["settings"].pop("token_quota_timezone")
    service.store.set_platform_setting("runtime.config", saved, updated_by="test")
    assert service.migrate_stored_runtime_config() is True
    assert service.migrate_stored_runtime_config() is False
    values = service.runtime_config()["settings"]
    assert values["token_quota_day_start"] == "09:00"
    assert values["token_quota_timezone"] == "Asia/Shanghai"
