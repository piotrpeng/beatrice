"""生产 RunExecution 收尾：明确永久拒绝可退出，临时故障按原序完整重送。"""
from __future__ import annotations

import copy
import io
import json
import threading
import urllib.error
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_node.team import engines
from awb_node.team import runner as mod
from awb_node.team.engines import TurnRequest
from awb_node.team.turn_patches import workspace_lock


class BoundedWait:
    """回归无限循环时同步失败，绝不遗留占锁的后台执行线程。"""

    def __init__(self):
        self.calls = 0

    def wait(self, timeout):
        self.calls += 1
        assert self.calls <= 12, "RunExecution is retrying a permanently rejected delivery"
        return False


class HTTPControlPlane:
    def __init__(self, failures):
        self.failures = list(failures)
        self.attempts = []
        self.accepted = []
        self.paths = []
        self.execution = None

    def urlopen(self, request, **kwargs):
        path = request.full_url
        body = json.loads(request.data)
        self.paths.append(path)
        if path.endswith('/claim'):
            return io.BytesIO(b'{"result":{"accepted":true}}')
        if path.endswith('/start'):
            return io.BytesIO(b'{"result":{"status":"running","cancel":false}}')
        if path.endswith('/raw-events'):
            self.attempts.append(copy.deepcopy(body))
            if self.failures:
                error = self.failures.pop(0)
                if isinstance(error, tuple):
                    status, code = error
                    raise urllib.error.HTTPError(path, status, 'rejected', {},
                        io.BytesIO(json.dumps({'error': 'delivery refused', 'code': code}).encode()))
                raise error
            self.accepted.append(copy.deepcopy(body))
        elif path.endswith(('/complete', '/fail')):
            assert self.execution.sink.drained(), "final report preceded raw event acknowledgement"
            assert self.accepted[-1]['raw_events'][-1]['event']['type'] == 'team_run_finished'
        return io.BytesIO(b'{"result": {}}')


def production_run(monkeypatch, tmp_path, engine, failures, *, waiting=False):
    cp = HTTPControlPlane(failures)
    monkeypatch.setattr(mod.urllib.request, 'urlopen', cp.urlopen)
    monkeypatch.setattr(mod, 'CLOSE_FLUSH_RETRY_SEC', (0, 0))
    # 只关闭定时调度；真实 close / flush 和 RunExecution 的重试循环照常执行。
    monkeypatch.setattr(mod.MessageSink, '_loop', lambda self: None)
    monkeypatch.setattr(mod.RawEventSink, '_loop', lambda self: None)
    monkeypatch.setattr(engines.ClaudeTurn, '_reader', lambda self: None)
    monkeypatch.setattr(engines.CodexTurn, '_reader', lambda self: None)
    transport = SimpleNamespace(closed=False, close_calls=0)

    def close():
        transport.closed = True
        transport.close_calls += 1

    transport.close = close
    transport.connect = lambda path: None
    transport.sendall = lambda data: None
    transport.send = lambda data: None

    def emit(turn):
        turn.sink.session('native-session')
        if waiting:
            turn._hold('question-held', 'ask_user_question', {'method': 'ask', 'params': {}})
            assert turn._waiting() and not turn._done.is_set()
            # reader 正在等待回答；独立 sender 在此时遇到永久拒绝。
            callback_finished = threading.Event()
            original = turn.sink.on_delivery_error

            def cancelled():
                try:
                    # 回调可以重新进入投递路径；同步持锁调用会在这里死锁。
                    turn.sink.flush()
                    original()
                finally:
                    callback_finished.set()

            turn.sink.on_delivery_error = cancelled
            turn.sink.flush()
            if turn.sink.delivery_error is None:
                # 临时错误不得打断挂起问答，恢复后原队头可送达。
                assert not turn._done.is_set() and turn._waiting()
                assert not cp.execution.cancelled.is_set()
                turn.sink.flush()
                assert turn.sink.drained()
                turn.reply('question-held', {'answer': 'continue'})
                turn._done.set()
                return
            assert callback_finished.wait(2), 'permanent rejection did not interrupt the waiting engine'
            assert turn._done.is_set() and not turn._waiting()
            return
        for index in range(150):
            turn.sink.raw_event({'type': 'stream_event', 'index': index,
                                 'data': '完整原始内容' + 'x' * 9000})
        turn.sink.interaction('question-1', 'ask', {'question': '原始问题'}, status='resolved')
        turn._result.session_id = 'native-session'
        turn._result.output = 'done'
        turn._done.set()

    if engine == 'claude':
        monkeypatch.setattr(engines.socket, 'AF_UNIX', getattr(engines.socket, 'AF_UNIX', 1), raising=False)
        monkeypatch.setattr(engines.socket, 'socket', lambda *a, **kw: transport)
        monkeypatch.setattr(engines.ClaudeTurn, '_call', lambda *a, **kw: {})
        monkeypatch.setattr(engines.ClaudeTurn, '_start_query', lambda self: None)
        monkeypatch.setattr(engines.ClaudeTurn, '_send_user', lambda self, text: emit(self))
    else:
        from websockets.sync import client

        class Connection:
            def __enter__(self):
                return transport

            def __exit__(self, *args):
                close()

        monkeypatch.setattr(client, 'unix_connect', lambda *a, **kw: Connection())
        monkeypatch.setattr(engines.CodexTurn, '_run_turn', emit)

    data = {'run_id': 'run-delivery', 'run_token': 'test-receipt', 'chat_id': 'chat-delivery', 'generation': 'generation-1',
            'engine': engine, 'workspace': {'type': 'scratch'}}
    op = SimpleNamespace(id='operator', personal_root=str(tmp_path / 'operator'))
    workspace = str(mod.gc.task_dir(op, data))
    req = TurnRequest(session_key='team-run-delivery', cwd=workspace, model='model', prompt='hello',
                      brief='', env={}, mcp_servers={}, chat_id=data['chat_id'])
    released = []
    recorded = []
    wait = BoundedWait()
    runner = SimpleNamespace(
        cp=mod.CPClient(SimpleNamespace(control_plane_url='http://cp', node_id='node'), 'credential'),
        ccmgr=SimpleNamespace(ensure_daemon=lambda op: Path('cc.sock')),
        codex=SimpleNamespace(ensure_daemon=lambda op: None, control_socket=lambda oid: Path('codex.sock')),
        gc=SimpleNamespace(enter=lambda *a: workspace, leave=lambda *a: released.append(a)),
        store=SimpleNamespace(bind_usage_session=lambda *a: None),
        operator_for=lambda payload: op,
        prepare_workspace=lambda *a: {'cwd': workspace, 'workspace': 'workspace'},
        prepare_chat_temp_dir=lambda *a: str(tmp_path / 'chat-temp'),
        capture_chat_files=lambda *a, **kw: None,
        create_session=lambda *a: 'node-session', admit_payer=lambda *a: None,
        build_scoped_request=lambda *a, **kw: req, record_usage=lambda *a: recorded.append(a),
        _stop=wait, _lock=threading.Lock(), executions={})
    execution = mod.RunExecution(runner, data)
    interrupted = threading.Event()
    cancel = execution.cancel

    def cancel_execution():
        try:
            cancel()
        finally:
            interrupted.set()

    execution.cancel = cancel_execution
    cp.execution = execution
    runner.executions[execution.run_id] = execution
    return SimpleNamespace(execution=execution, cp=cp, runner=runner, transport=transport,
                           released=released, recorded=recorded, workspace=workspace, wait=wait,
                           interrupted=interrupted)


def assert_released(case):
    if case.execution.sink.delivery_error is not None:
        assert case.interrupted.wait(2), 'execution-specific interrupt callback did not finish'
    assert case.execution.status == 'finished'
    assert case.transport.closed and case.transport.close_calls == 1
    assert len(case.released) == len(case.recorded) == 1
    assert not case.execution.sink._thread.is_alive()
    assert case.execution._workspace_guard is None
    acquired = threading.Event()

    def next_writer():
        with workspace_lock(case.workspace):
            acquired.set()

    writer = threading.Thread(target=next_writer, daemon=True)
    writer.start()
    writer.join(1)
    assert acquired.is_set(), 'workspace lock was not released'


@pytest.mark.parametrize('engine', ['claude', 'codex'])
@pytest.mark.parametrize('blips', [0, 3])
@pytest.mark.parametrize('rejection', [(404, 'team_run_not_found'), (404, 'team_chat_not_found'),
                                      (410, ''), (409, 'team_chat_stale_generation')])
def test_permanent_rejection_finishes_production_run_without_acknowledging_events(
        monkeypatch, tmp_path, engine, rejection, blips):
    case = production_run(monkeypatch, tmp_path, engine, [(503, '')] * blips + [rejection] * 20)
    case.execution.run()
    assert_released(case)
    sink = case.execution.sink
    assert sink.delivery_error.status == rejection[0]
    assert sink.delivery_error.code == rejection[1]
    assert sink.cancel_requested and not sink.drained()
    assert [event['run_seq'] for event in sink._raw_buf] == list(range(1, 153))
    assert sink._raw_buf[-1]['event']['type'] == 'team_run_finished'
    assert sink._interaction_buf[0]['request']['question'] == '原始问题'
    attempts = blips + 1
    assert len(case.cp.attempts) == attempts and case.wait.calls == max(0, blips - 2)
    assert not any(path.endswith(('/complete', '/fail')) for path in case.cp.paths)
    sink.flush()
    sink.close()
    assert len(case.cp.attempts) == attempts
    assert mod.TeamRunner._active(case.runner) == []
    assert not case.runner.executions


@pytest.mark.parametrize('engine', ['claude', 'codex'])
@pytest.mark.parametrize('failure', [
    (400, 'invalid_request'), (401, 'unauthorized'), (403, 'forbidden'),
    (408, ''), (409, 'team_chat_event_gap'), (409, ''), (413, ''), (425, ''),
    (429, ''), (500, ''), (502, ''), (503, ''),
    urllib.error.URLError('connection reset'), TimeoutError('timed out'),
])
def test_temporary_or_unclassified_errors_preserve_order_until_production_cleanup(
        monkeypatch, tmp_path, engine, failure):
    # 超过 close 的重试次数，必须走到 RunExecution 的实际等待路径后才能恢复。
    case = production_run(monkeypatch, tmp_path, engine, [failure] * 6)
    case.execution.run()
    assert_released(case)
    assert case.wait.calls == 4
    assert case.execution.sink.delivery_error is None and case.execution.sink.drained()
    assert case.cp.attempts[:7] == [case.cp.attempts[0]] * 7
    delivered = [event for body in case.cp.accepted for event in body['raw_events']]
    assert [event['run_seq'] for event in delivered] == list(range(1, 153))
    assert [event['event']['index'] for event in delivered[1:-1]] == list(range(150))
    assert all(event['event']['data'] == '完整原始内容' + 'x' * 9000 for event in delivered[1:-1])
    assert delivered[-1]['event'] == {'type': 'team_run_finished', 'status': 'completed'}
    interactions = [item for body in case.cp.accepted for item in body['interactions']]
    assert interactions == [{'request_id': 'question-1', 'kind': 'ask',
                             'request': {'question': '原始问题'}, 'status': 'resolved'}]
    assert case.cp.paths[-1].endswith('/complete')
    assert mod.TeamRunner._active(case.runner) == []


@pytest.mark.parametrize('engine', ['claude', 'codex'])
def test_permanent_404_interrupts_production_engine_waiting_for_answer(monkeypatch, tmp_path, engine):
    case = production_run(monkeypatch, tmp_path, engine, [(404, 'team_run_not_found')] * 20, waiting=True)
    case.execution.run()
    assert_released(case)
    assert case.execution.cancelled.is_set()
    assert case.execution.turn._done.is_set() and not case.execution.turn._waiting()
    assert case.recorded[0][-1].interrupted
    assert not case.execution.sink.drained()
    assert len(case.cp.attempts) == 1
    assert [item['status'] for item in case.execution.sink._interaction_buf] == ['pending', 'resolved']
    finished = case.execution.sink._raw_buf[-1]['event']
    assert finished['type'] == 'team_run_finished' and finished['status'] == 'cancelled'
    assert not any(path.endswith(('/complete', '/fail')) for path in case.cp.paths)
    assert mod.TeamRunner._active(case.runner) == []


@pytest.mark.parametrize('engine', ['claude', 'codex'])
def test_temporary_failure_keeps_production_question_waiting_until_recovery(monkeypatch, tmp_path, engine):
    case = production_run(monkeypatch, tmp_path, engine, [(503, '')], waiting=True)
    case.execution.run()
    assert_released(case)
    assert not case.execution.cancelled.is_set()
    assert case.execution.sink.delivery_error is None
    assert case.execution.sink.drained()
    assert case.cp.attempts[0] == case.cp.attempts[1]
    assert case.cp.paths[-1].endswith('/complete')


@pytest.mark.parametrize("engine", ["claude", "codex"])
@pytest.mark.parametrize("rejection", ["claim", "start", "start_http"])
def test_rejected_dispatch_never_runs_an_engine(monkeypatch, tmp_path, engine, rejection):
    f = production_run(monkeypatch, tmp_path, engine, [])
    original = f.runner.cp.post

    def post(path, body, **kwargs):
        if path.endswith("/start") and rejection == "start_http":
            raise mod.CPError("dispatch ended", status=409)
        if path.endswith("/" + rejection):
            return {"accepted": False} if rejection == "claim" else {"status": "failed", "cancel": False}
        return original(path, body, **kwargs)

    f.runner.cp.post = post
    f.runner.drop_ssh_target = lambda *args: None
    called = []
    monkeypatch.setattr(mod, "make_turn", lambda *args, **kwargs: called.append(True))
    f.execution.run()
    assert f.execution.status == "finished"
    assert called == []
    assert f.cp.attempts == []
    assert not any(p.endswith(("/complete", "/fail")) for p in f.cp.paths)
    if rejection != "claim":
        assert len(f.released) == 1


def test_cleanup_resolves_the_employee_uid_on_the_runner():
    import os
    import pwd
    from awb_node.team.runner import TeamRunner

    runner = TeamRunner.__new__(TeamRunner)
    uid = os.getuid()
    assert runner.operator_uid(SimpleNamespace(unix_user=pwd.getpwuid(uid).pw_name)) == uid
