#!/usr/bin/env python3
"""Set PR_SET_DUMPABLE=0 then exec the remaining argv.

Same-uid peers cannot read /proc/<pid>/environ of a non-dumpable process.
Used as the first command inside the operator sandbox (cc-mgr / Claude).
"""
from __future__ import annotations

import os
import sys

try:
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    PR_SET_DUMPABLE = 4
    libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
except Exception:
    pass

if len(sys.argv) < 2:
    sys.stderr.write("awb-undumpable: missing command\n")
    sys.exit(127)
os.execvp(sys.argv[1], sys.argv[1:])
