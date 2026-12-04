#!/bin/bash
# In-container OS isolation verification for the AWB Docker lab.
# Run inside awb-server container (or via docker run --entrypoint bash).
set -euo pipefail

echo "== 1. create per-operator Linux users =="
useradd -m -s /bin/bash -u 30001 awb_dock_alice 2>/dev/null || true
useradd -m -s /bin/bash -u 30002 awb_dock_bob 2>/dev/null || true

echo "== 2. per-operator data trees with 0700 owners =="
mkdir -p /data/isolation/operators/alice/home/tmp /data/isolation/operators/alice/home/.claude \
         /data/isolation/operators/alice/workspaces /data/isolation/operators/alice/state \
         /data/isolation/operators/bob/home/tmp /data/isolation/operators/bob/home/.claude \
         /data/isolation/operators/bob/workspaces /data/isolation/operators/bob/state
chown -R awb_dock_alice:awb_dock_alice /data/isolation/operators/alice
chown -R awb_dock_bob:awb_dock_bob /data/isolation/operators/bob
# 个人目录这一级归 root 0755：operator 不能改名 / 替换 home、workspaces、state
chown root:root /data/isolation/operators/alice /data/isolation/operators/bob
chmod 755 /data/isolation/operators/alice /data/isolation/operators/bob
chmod 700 /data/isolation/operators/alice/home /data/isolation/operators/alice/home/tmp /data/isolation/operators/alice/home/.claude \
        /data/isolation/operators/alice/workspaces /data/isolation/operators/alice/state \
        /data/isolation/operators/bob/home /data/isolation/operators/bob/home/tmp /data/isolation/operators/bob/home/.claude \
        /data/isolation/operators/bob/workspaces /data/isolation/operators/bob/state

echo "== 3. bob writes a secret, alice (as uid) must not read it =="
echo "bob-top-secret" > /data/isolation/operators/bob/workspaces/secret.txt
chown awb_dock_bob:awb_dock_bob /data/isolation/operators/bob/workspaces/secret.txt
chmod 600 /data/isolation/operators/bob/workspaces/secret.txt
if su awb_dock_alice -s /bin/bash -c "cat /data/isolation/operators/bob/workspaces/secret.txt" >/dev/null 2>&1; then
  echo "FAIL: alice read bob secret via DAC"; exit 1
fi
echo "OK: DAC blocks alice -> bob file"

echo "== 4. spawn_as_operator drops uid + stamps HOME =="
PYTHONPATH=/opt/awb/server/shared:/opt/awb/server/execution-node python - <<'EOF'
from awb_common.isolation import spawn_as_operator, build_child_env
from awb_common.config import Settings
from awb_common.store.types import Operator
from pathlib import Path
import os

s = Settings(data_dir=Path("/data"))
op_a = Operator("op_alice","alice","Alice","/data/isolation/operators/alice","2026-01-01",
    unix_user="awb_dock_alice", unix_uid=30001, unix_gid=30001,
    home_dir="/data/isolation/operators/alice/home", created_unix=True)
env = build_child_env(s, unix_user="awb_dock_alice", home_dir=Path("/data/isolation/operators/alice/home"))
p = spawn_as_operator(s, op_a, ["sh","-c","id > /data/isolation/operators/alice/home/id.txt && echo HOME=$HOME >> /data/isolation/operators/alice/home/id.txt"], cwd=Path("/data/isolation/operators/alice"), env=env)
p.wait(timeout=10)
data = Path("/data/isolation/operators/alice/home/id.txt").read_text()
assert "uid=30001" in data, f"uid not dropped: {data}"
assert "HOME=/data/isolation/operators/alice/home" in data, f"HOME not stamped: {data}"
st = os.stat("/data/isolation/operators/alice/home/id.txt")
assert st.st_uid == 30001, f"file owner {st.st_uid} != 30001"
print("OK: spawn uid=30001, HOME stamped, file owner correct")
EOF

echo "== 5. env allowlist drops DB/admin secrets =="
PYTHONPATH=/opt/awb/server/shared:/opt/awb/server/execution-node python - <<'EOF'
import os
from awb_common.isolation import build_child_env
from awb_common.config import Settings
from pathlib import Path
os.environ["AWB_MYSQL_PASSWORD"]="super-secret-db-pass"
os.environ["AWB_ADMIN_TOKEN"]="admin-token-secret"
s = Settings(data_dir=Path("/data"))
env = build_child_env(s, unix_user="awb_dock_alice", home_dir=Path("/data/isolation/operators/alice/home"))
assert "AWB_MYSQL_PASSWORD" not in env and "super-secret-db-pass" not in env.values()
assert "AWB_ADMIN_TOKEN" not in env and "admin-token-secret" not in env.values()
print("OK: child env carries no DB/admin secrets")
EOF

echo "== 6. doctor_operator on real provisioned identity =="
PYTHONPATH=/opt/awb/server/shared:/opt/awb/server/execution-node python - <<'EOF'
from awb_common.isolation import doctor_operator
from awb_common.config import Settings
from awb_common.store.types import Operator
from pathlib import Path
s = Settings(data_dir=Path("/data"))
op_a = Operator("op_alice","alice","Alice","/data/isolation/operators/alice","2026-01-01",
    unix_user="awb_dock_alice", unix_uid=30001, unix_gid=30001,
    home_dir="/data/isolation/operators/alice/home", created_unix=True)
doc = doctor_operator(op_a, s)
print("doctor:", {c["name"]: c["ok"] for c in doc["checks"]}, "all_ok=", doc["ok"])
assert doc["ok"] is True, "doctor should pass for provisioned identity"
print("OK: doctor all green")
EOF

echo "== 7. bwrap sandbox: only personal_root visible =="
if ! command -v bwrap >/dev/null 2>&1; then
  echo "FAIL: bwrap missing"; exit 1
fi
PYTHONPATH=/opt/awb/server/shared:/opt/awb/server/execution-node python - <<'EOF'
from awb_common.isolation import spawn_as_operator, build_child_env
from awb_common.config import Settings
from awb_common.store.types import Operator
from pathlib import Path
import os, subprocess

s = Settings(
    data_dir=Path("/data"),
    isolation_sandbox_backend="bwrap",
)
root = Path("/data/isolation/operators/alice")
op = Operator(
    "op_alice", "alice", "Alice", str(root), "2026-01-01",
    unix_user="awb_dock_alice", unix_uid=30001, unix_gid=30001,
    home_dir=str(root / "home"), created_unix=True,
)
env = build_child_env(s, unix_user="awb_dock_alice", home_dir=root / "home")
mark = "sk-leakmark-9f3c"
env["ANTHROPIC_API_KEY"] = mark
env["LEAK_MARK"] = mark
# Detection strings are referenced via $LEAK_MARK / $SRV_MARK only, so the test
# script text itself never contains them (avoid self-match false positives).
env["SRV_MARK"] = "python.*awb[_-]serv[e]r"
script = r"""
set +e
echo UID=$(id -u)
test -r /data/isolation/operators/alice/home && echo HOME_OK
test -e /opt/awb/server && echo SERVER_LEAK || echo SERVER_BLOCKED
test -e /data/alice-profile.json && echo PROFILE_LEAK || echo PROFILE_BLOCKED
test -e /data/isolation/operators/bob && echo PEER_LEAK || echo PEER_BLOCKED
test -r /usr/bin/id && echo USR_OK
echo "--- env must reach child, cmdline/ps must stay clean ---"
printenv ANTHROPIC_API_KEY | grep -qaF "$LEAK_MARK" && echo KEY_OK || echo KEY_MISSING
grep -qaF "$LEAK_MARK" /proc/1/cmdline 2>/dev/null && echo CMDLINE_LEAK || echo CMDLINE_CLEAN
PSFILE=$(mktemp); ps aux > "$PSFILE" 2>/dev/null
grep -qaF "$LEAK_MARK" "$PSFILE" && echo PS_LEAK || echo PS_CLEAN
grep -qaE "$SRV_MARK" "$PSFILE" && echo SERVER_PROC_LEAK || echo SERVER_PROC_HIDDEN
rm -f "$PSFILE"
"""
p = spawn_as_operator(
    s, op, ["bash", "-c", script],
    cwd=root, env=env,
    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
)
out = p.communicate(timeout=15)[0]
text = out.decode("utf-8", "replace") if isinstance(out, (bytes, bytearray)) else str(out)
print(text)
assert p.returncode == 0, f"bwrap exit {p.returncode}: {text}"
assert "UID=30001" in text, text
assert "HOME_OK" in text, text
assert "SERVER_BLOCKED" in text, text
assert "PROFILE_BLOCKED" in text, text
assert "PEER_BLOCKED" in text, text
assert "USR_OK" in text, text
assert "KEY_OK" in text, text
assert "CMDLINE_CLEAN" in text, text
assert "PS_CLEAN" in text, text
assert "SERVER_PROC_HIDDEN" in text, text
print("OK: env reaches child; cmdline/ps clean; server proc hidden; FS blocked")
EOF

echo
echo "CONTAINER_OS_ISOLATION_OK"
