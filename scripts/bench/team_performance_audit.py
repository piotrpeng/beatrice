"""Synthetic, offline TeamHarness HTTP autopilot-list audit (SQLite, NOT production MySQL).

Run at repository root: python scripts/bench/team_performance_audit.py --out scripts/bench/team_performance_audit.autopilots.json
Uses real TestClient HTTP routing/auth/list/view/_created_via_employee. Fixtures alone are inserted directly.
Never imports pytest conftest/test_mysql_util, never connects to network, never uses existing account data.
All rows and temporary directory are private to a new SQLite-memory TeamHarness and destroyed in finally.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import math
import os
import platform
import socket
import statistics
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
for name in ('tests', 'shared', 'control-plane', 'execution-node'):
    sys.path.insert(0, str(ROOT / 'server' / name))
# Import-only Windows shim: these POSIX operations must never execute in this audit.
if os.name == 'nt':
    for name in ('O_DIRECTORY', 'O_NOFOLLOW'):
        if not hasattr(os, name):
            setattr(os, name, 0)

from sqlalchemy import event
import sqlalchemy
from awb_cp.team import models as tm
from awb_cp.team.autopilots import RULE_VERSION_ACTION
from awb_cp.team.core import iso
from team_harness import TeamHarness


_original_socket_connect = socket.socket.connect


def deny_connect(sock, address, *args, **kwargs):
    # Windows asyncio creates its wakeup pipe with stdlib socketpair(), whose
    # implementation needs one loopback connect. Permit only that exact caller.
    caller = sys._getframe(1)
    if (caller.f_code.co_name == 'socketpair' and caller.f_code.co_filename == socket.__file__
            and isinstance(address, tuple) and address[0] in ('127.0.0.1', '::1')):
        return _original_socket_connect(sock, address)
    raise AssertionError('Network forbidden: offline synthetic audit only')


def run_case(a: int, v: int, matched: bool, samples: int) -> dict:
    h = TeamHarness()
    try:
        assert h.store.engine.dialect.name == 'sqlite', 'refuse non-private DB'
        alice = h.add_user('acc-audit-owner')
        response = h.client.post('/team/v1/spaces', headers=alice['headers'],
                                 json={'name': 'acc-audit-space', 'slug': 'acc-audit-space', 'issue_prefix': 'ACC'})
        assert response.status_code == 200, response.text
        space = response.json()['result']['id']
        ai = h.store.create_user(username='acc-audit-employee', password='acc-synthetic-password', kind='ai')
        at = iso()
        with h.ctx.session() as s:
            s.add(tm.TeamEmployee(model='acc-model', user_id=ai['id'], space_id=space, owner_id=alice['id'],
                                  name='acc-audit-employee', avatar='', engine='claude', access='space',
                                  access_members_json=[], starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=at, updated_at=at))
            for i in range(a):
                s.add(tm.TeamAutopilot(id=f'acc-autopilot-{i}', space_id=space, title=f'acc-autopilot-{i}',
                                      description='acc-synthetic-runbook', assignee_type='employee', assignee_id=ai['id'],
                                      created_by=alice['id'], created_at=at, updated_at=at))
            # V is total employee rule-version rows in the space, not V per automation.
            # unmatched: rows refer to other/archived rules. matched: first A refer to listed rules.
            for i in range(v):
                target = f'acc-autopilot-{i}' if matched and i < a else f'acc-other-rule-{i}'
                s.add(tm.TeamActivity(id=f'acc-version-{i:05d}', space_id=space, issue_id=None,
                                     actor_type='employee', actor_id=ai['id'], action=RULE_VERSION_ACTION,
                                     details_json={'autopilot_id': target, 'acc_audit_marker': True}, created_at=at))
        url = f'/team/v1/spaces/{space}/autopilots'
        def request():
            r = h.client.get(url, headers=alice['headers'])
            assert r.status_code == 200, r.text
            result = r.json()['result']
            assert len(result) == a
            expected = ai['id'] if matched and v >= a else None
            assert all(x['created_via_employee_id'] == expected for x in result)
            return result
        for _ in range(3):
            request()
        times = []
        for _ in range(samples):
            start = time.perf_counter()
            request()
            times.append((time.perf_counter() - start) * 1000)
        # Separate counted request: SQL before_cursor_execute and ORM load are true SQLAlchemy events.
        # JSON decoder counts each materialized rule-version document (even reused ORM identity),
        # CountingDict counts actual Python generator .get comparisons without changing algorithm.
        counters = {'sql_total': 0, 'sql_activity_select': 0, 'activity_orm_loads': 0,
                    'activity_json_materialized': 0, 'activity_documents_examined': 0}
        def before(conn, cursor, statement, parameters, context, executemany):
            counters['sql_total'] += 1
            if statement.lstrip().upper().startswith('SELECT') and 'FROM team_activity' in statement:
                counters['sql_activity_select'] += 1
        def load(target, context):
            counters['activity_orm_loads'] += 1
        class CountingDict(dict):
            def get(self, key, default=None):
                if key == 'autopilot_id':
                    counters['activity_documents_examined'] += 1
                return super().get(key, default)
        def decode(text):
            obj = json.loads(text)
            if isinstance(obj, dict) and obj.get('acc_audit_marker'):
                counters['activity_json_materialized'] += 1
                return CountingDict(obj)
            return obj
        event.listen(h.store.engine, 'before_cursor_execute', before)
        event.listen(tm.TeamActivity, 'load', load)
        # SQLAlchemy caches JSON result processors; set before a new SELECT compiled cache.
        dialect = h.store.engine.dialect
        original = dialect._json_deserializer
        dialect._json_deserializer = decode
        h.store.engine.clear_compiled_cache()
        # Type's dialect adaptation caches processors too. Set cached adapted JSON type decoder
        # by using a fresh dialect type memo before the counted request only.
        dialect._type_memos.clear()
        try:
            request()
        finally:
            dialect._json_deserializer = original
            event.remove(h.store.engine, 'before_cursor_execute', before)
            event.remove(tm.TeamActivity, 'load', load)
        assert counters['sql_activity_select'] == a, counters
        assert counters['activity_json_materialized'] == a * v, counters
        if not matched:
            assert counters['activity_documents_examined'] == a * v, counters
        times.sort()
        return {'A': a, 'V': v, 'fixture': 'first-A-match' if matched else 'all-unmatched',
                'median_ms': statistics.median(times), 'p95_ms': times[math.ceil(len(times) * .95)-1],
                'samples': samples, **counters}
    finally:
        h.client.close()
        h.store.engine.dispose()
        temp = h.data_dir
        h.close()
        assert not temp.exists(), f'temp cleanup failed: {temp}'


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--out', type=Path)
    p.add_argument('--samples', type=int, default=21)
    args = p.parse_args()
    assert args.samples >= 5
    with patch.object(socket.socket, 'connect', deny_connect), patch.object(socket, 'create_connection', deny_connect):
        records = [run_case(a, v, False, args.samples) for a in (1, 10, 30) for v in (0, 100, 1000)]
        # Additional early-exit contrast: query/materialization versus examined rows.
        records.extend(run_case(a, 1000, True, args.samples) for a in (1, 10, 30))
    src = ROOT / 'server/control-plane/awb_cp/team/autopilots.py'
    report = {'kind': 'synthetic-offline-TeamHarness-real-HTTP-SQLite',
              'recorded_at': datetime.now(timezone.utc).isoformat(),
              'machine': {'platform': platform.platform(), 'processor': platform.processor(),
                          'python': sys.version, 'sqlalchemy': sqlalchemy.__version__},
              'source': str(src.relative_to(ROOT)), 'sha256': hashlib.sha256(src.read_bytes()).hexdigest(),
              'boundaries': ['SQLite in-memory; NOT MySQL latency/query-plan/production benchmark',
                             'Fresh TeamHarness per A/V combination; 3 warmups, measured requests uninstrumented',
                             'True in-process TestClient HTTP path, no TCP/ASGI server/network latency',
                             'No triggers/runs/project/subscribers/collaborators; same assignee and creator; no background jobs',
                             'V total employee rule versions in space; unmatched versions belong to acc-other-rule IDs',
                             'Counted request separate; ORM load events vs JSON materializations vs generator examined documents',
                             'Windows missing POSIX constants shim import-only; no POSIX safety function exercised',
                             'External socket connections denied; only stdlib Windows asyncio socketpair loopback permitted; finally disposes private DB and cleans system temp'],
              'records': records}
    output = json.dumps(report, indent=2, ensure_ascii=False) + '\n'
    if args.out:
        args.out.write_text(output, encoding='utf-8', newline='\n')
    print(output)

if __name__ == '__main__':
    main()
