#!/usr/bin/env python3
"""upstream_gate 的判定自检:清单能解析、路径归一、reject/warn 各自命中。"""

import fnmatch
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from upstream_gate import load_rules, normalize  # noqa: E402

rules = load_rules()


def hits(path: str, section: str) -> bool:
    p = normalize(path)
    return any(fnmatch.fnmatch(p, pat) for pat in rules[section])


assert rules["reject"] and rules["warn"] and rules["content-warn"], "清单小节不能为空"

# 本仓路径与上游路径都要能匹配到同一条规则
assert normalize("client/packages/device-link/src/topics.ts") == "packages/device-link/src/topics.ts"
assert hits("client/packages/device-link/src/topics.ts", "reject")
assert hits("packages/device-link/src/topics.ts", "reject")

# 已藏入口:精确文件名与目录通配各验一条
assert hits("apps/desktop/src/renderer/components/settings/ImBotSection.tsx", "reject")
assert hits("apps/desktop/src/renderer/features/remote-device/ControlledBanner.tsx", "reject")
assert hits("apps/desktop/src/renderer/features/plugin/GhostPluginPage.tsx", "reject")

# plugin 目录是混的:AWB 自己的页面绝不能被拒
assert not hits("apps/desktop/src/renderer/features/plugin/AwbClaudePluginPage.tsx", "reject")
# 主线文件不能被拒
assert not hits("apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx", "reject")
assert not hits("apps/desktop/src/main/maker-host/index.ts", "reject")

# warn 只提示,不能同时落进 reject
assert hits("apps/desktop/drizzle/meta/_journal.json", "warn")
assert not hits("apps/desktop/drizzle/meta/_journal.json", "reject")
assert hits("apps/desktop/src/preload/preload.ts", "warn")

print("UPSTREAM_GATE_RULES_OK")
