from __future__ import annotations

import importlib.util
import json
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("migrate_legacy_global_settings.py")
SPEC = importlib.util.spec_from_file_location("migrate_legacy_global_settings", SCRIPT)
assert SPEC and SPEC.loader
migration = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = migration
SPEC.loader.exec_module(migration)


class GlobalSettingsMigrationTests(unittest.TestCase):
    def current(self):
        return {"revision": 5, "settings": {**migration.DEFAULTS, "gateway_default_model": "gpt-5.6-luna", "workspace_quota_bytes": 0, "model_overrides": {"gpt-5.6-luna": {"context_window": 1_000_000}}}}

    def legacy(self):
        return {"gateway_base_url": "http://gateway", "gateway_api_key": "secret-key", "gateway_default_model": "grok-4.6", "workspace_quota_bytes": 5_000, "gitlab_token": "gitlab-secret", "model_overrides": {"grok-4.6": {"context_window": 1_000_000}}}

    def test_default_conflicts_block(self):
        _, conflicts, _, blockers = migration.merge(self.current(), self.legacy(), overwrite=False, keep_conflicts=False)
        self.assertIn("gateway_default_model", conflicts)
        self.assertEqual(blockers, ["current_runtime_conflict"])

    def test_keep_current_conflicts_recovers_missing_values(self):
        desired, conflicts, changed, blockers = migration.merge(self.current(), self.legacy(), overwrite=False, keep_conflicts=True)
        self.assertEqual(blockers, [])
        self.assertIn("gateway_default_model", conflicts)
        self.assertEqual(desired["settings"]["gateway_default_model"], "gpt-5.6-luna")
        self.assertEqual(desired["settings"]["workspace_quota_bytes"], 0)
        self.assertEqual(desired["settings"]["gateway_base_url"], "http://gateway")
        self.assertEqual(desired["settings"]["gateway_api_key"], "secret-key")
        self.assertIn("grok-4.6", desired["settings"]["model_overrides"])
        self.assertIn("gateway_api_key", changed)

    def test_overwrite_uses_legacy_values(self):
        desired, conflicts, _, blockers = migration.merge(self.current(), self.legacy(), overwrite=True, keep_conflicts=False)
        self.assertEqual(conflicts, [])
        self.assertEqual(blockers, [])
        self.assertEqual(desired["settings"]["gateway_default_model"], "grok-4.6")

    def test_secret_summary_never_contains_plaintext(self):
        rendered = json.dumps(migration.summarize("settings", self.legacy()))
        self.assertNotIn("secret-key", rendered)
        self.assertNotIn("gitlab-secret", rendered)
        self.assertEqual(migration.summarize("gateway_api_key", "secret-key")["length"], 10)


if __name__ == "__main__":
    unittest.main()
