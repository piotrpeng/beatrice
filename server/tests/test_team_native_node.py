"""Team chat 原生节点合同；transport / 系统调用用依赖替身，不启动 daemon。"""
from __future__ import annotations

import json
import queue
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_node.team.engines import ClaudeTurn, CodexTurn, EngineError, TurnRequest, TurnResult
from awb_node.team.runner import CPClient, RawEventSink, RunExecution, TeamRunner
from awb_node.team.chat_files import chat_files_root, chat_file_target


class CP:
    def __init__(self):
        self.calls = []
        self.fail = False

    def post(self, path, body, **kwargs):
        if self.fail and path.endswith('/raw-events'):
            raise RuntimeError('offline')
        self.calls.append((path, json.loads(json.dumps(body))))
        if path.endswith('/claim'):
            return {'accepted': True}
        return {'status': 'running', 'cancel': False, 'generation': 'gen-1', 'revision': 3}


def payload():
    return {'run_id': 'run-1', 'run_token': 'test-receipt', 'chat_id': 'chat-1', 'engine': 'claude', 'generation': 'gen-1',
            'chat_revision': 3, 'employee': {'user_id': 'employee'}}


def test_run_workspace_guard_releases_when_sink_close_raises(monkeypatch, tmp_path):
    from awb_node.team.turn_patches import workspace_lock
    acquired = threading.Event()
    class BrokenSink:
        def __init__(self, *args):
            pass
        def close(self):
            raise RuntimeError("close failed")
    runner = SimpleNamespace(cp=CP())
    run = RunExecution(runner, payload())
    def fail_lifecycle():
        run._workspace_guard = workspace_lock(str(tmp_path))
        run._workspace_guard.__enter__()
        BrokenSink().close()
    monkeypatch.setattr(run, "_run", fail_lifecycle)
    with pytest.raises(RuntimeError, match="close failed"):
        run.run()
    def next_writer():
        with workspace_lock(str(tmp_path)):
            acquired.set()
    thread = threading.Thread(target=next_writer, daemon=True)
    thread.start()
    thread.join(2)
    assert acquired.is_set()
    assert run.status == "finished"


class Sink:
    def __init__(self):
        self.raw = []
        self.interactions = []
        self.sessions = []

    def raw_event(self, event, *, direction='inbound'):
        self.raw.append((direction, event))

    def interaction(self, request_id, kind, request, *, status):
        self.interactions.append((request_id, kind, request, status))

    def message(self, *args, **kwargs):
        pass

    def session(self, sid):
        self.sessions.append(sid)


def turn(engine='claude'):
    req = TurnRequest(session_key='team-run-1', cwd='/w', model='m', prompt='hello', brief='', env={},
                      mcp_servers={}, chat_id='chat-1')
    sink = Sink()
    if engine == 'claude':
        obj = ClaudeTurn(ccmgr=None, operator=SimpleNamespace(id='op'), req=req, sink=sink)
    else:
        obj = CodexTurn(codex=None, operator=SimpleNamespace(id='op'), req=req, sink=sink, shell_env={})
        obj._thread_id = 'thread-1'
    sent = []
    obj._send = sent.append
    return obj, sink, sent


@pytest.mark.parametrize('kind', ['ask_user_question', 'plan_review'])
def test_claude_reader_holds_question_and_replies_with_native_id(kind):
    obj, sink, sent = turn()
    obj._on_message({'type': 'request', 'id': 'native-id', 'method': 'approval/request',
                     'params': {'sessionId': 'another', 'kind': kind}})
    assert not sink.raw and not sent
    request = {'type': 'request', 'id': 'native-id', 'method': 'approval/request',
               'params': {'sessionId': 'team-run-1', 'kind': kind}}
    obj._on_message(request)
    assert obj._waiting() and not sent
    # reader 未被问答阻塞，仍能接收完整 SDK 内容。
    sdk = {'type': 'assistant', 'uuid': 'assistant-uuid', 'message': {'content': [
        {'type': 'thinking', 'thinking': 'x' * 25000, 'signature': 'original'}]}}
    obj._on_message({'type': 'notification', 'method': 'query/event',
                     'params': {'sessionId': 'team-run-1', 'message': sdk}})
    assert sink.raw[-1][1] == sdk
    response = {'kind': kind, 'answers': {'question': 'answer'}}
    obj.reply('native-id', response)
    assert sent[-1] == {'type': 'response', 'id': 'native-id', 'result': response}
    assert not obj._waiting() and sink.interactions[-1][-1] == 'resolved'


def test_claude_sends_uuid_to_real_query_send_and_start_anchor_separately():
    obj, sink, sent = turn()
    calls = []
    obj._call = lambda method, params, *args: calls.append((method, params))
    obj.req.resume_id = 'sdk-source'
    obj.req.resume_anchor = {'user_uuid': 'user-uuid', 'assistant_uuid': 'assistant-uuid', 'fork_session': True}
    obj._start_query()
    obj._send_user('text')
    start = calls[0][1]
    assert start['resumeSessionAt'] == 'assistant-uuid'
    assert start['interactive'] is True and start['extraOptions']['enableFileCheckpointing'] is True
    message = calls[1][1]['message']
    assert message['uuid'] and sink.raw[-1] == ('outbound', message)


def test_claude_chat_partial_options_and_reader_deliver_raw_deltas_before_result():
    cp = CP()
    sink = RawEventSink(cp, payload())
    obj, _, _ = turn()
    obj.sink = sink
    obj.req.extra_options = {'includePartialMessages': False}
    calls = []
    obj._call = lambda method, params, *args: calls.append((method, params))
    partials = [
        {'type': 'stream_event', 'uuid': 'thinking-delta', 'session_id': 'sdk-1',
         'parent_tool_use_id': None, 'event': {'type': 'content_block_delta', 'index': 0,
         'delta': {'type': 'thinking_delta', 'thinking': '思考' + 'x' * 25000}}},
        {'type': 'stream_event', 'uuid': 'text-delta', 'session_id': 'sdk-1',
         'parent_tool_use_id': None, 'event': {'type': 'content_block_delta', 'index': 1,
         'delta': {'type': 'text_delta', 'text': '增量正文'}}},
        {'type': 'stream_event', 'uuid': 'input-delta', 'session_id': 'sdk-1',
         'parent_tool_use_id': None, 'event': {'type': 'content_block_delta', 'index': 2,
         'delta': {'type': 'input_json_delta', 'partial_json': '{"command":"pwd"}'}}},
    ]
    try:
        obj._start_query()
        assert calls[0][0] == 'query/start'
        assert calls[0][1]['extraOptions']['includePartialMessages'] is True
        for event in partials:
            obj._on_message({'type': 'notification', 'method': 'query/event',
                             'params': {'sessionId': 'team-run-1', 'message': event}})
        sink.flush()
        reports = [body for path, body in cp.calls if path.endswith('/raw-events')]
        events = [entry for body in reports for entry in body['raw_events']]
        assert [entry['event'] for entry in events] == partials
        assert [entry['run_seq'] for entry in events] == [1, 2, 3]
        assert all(body['generation'] == 'gen-1' for body in reports)
        assert all(entry['generation'] == 'gen-1' and entry['direction'] == 'inbound' for entry in events)
        assert not obj._done.is_set()
        obj._on_message({'type': 'notification', 'method': 'query/event', 'params': {
            'sessionId': 'team-run-1', 'message': {'type': 'result', 'subtype': 'success', 'result': '完成'}}})
        assert obj._done.is_set()
    finally:
        sink.close()


def test_codex_scopes_requests_before_interaction_and_hides_auth_frames():
    obj, sink, sent = turn('codex')
    obj.codex = SimpleNamespace(_refreshed_tokens=lambda _: {'accessToken': 'SECRET'})
    obj._on_message({'id': 'foreign', 'method': 'item/tool/requestUserInput', 'params': {'threadId': 'other'}})
    assert not sent and not sink.raw
    obj._on_message({'id': 'refresh', 'method': 'account/chatgptAuthTokens/refresh', 'params': {}})
    assert sent[-1]['result']['accessToken'] == 'SECRET' and not sink.raw
    obj._on_message({'method': 'config/updated', 'params': {'secret': 'SECRET'}})
    obj._on_message({'id': 71, 'method': 'item/tool/requestUserInput', 'params': {'threadId': 'thread-1'}})
    assert obj._waiting() and obj._stalled() is None
    obj.reply(71, {'answers': {'q': {'answers': ['A']}}})
    assert sent[-1] == {'id': 71, 'result': {'answers': {'q': {'answers': ['A']}}}}
    assert not obj._waiting()
    assert 'SECRET' not in json.dumps(sink.raw)


@pytest.mark.parametrize('method', ['item/plan/requestApproval', 'plan_review', 'item/unknown/request'])
def test_codex_unknown_server_request_is_rejected_without_interaction(method):
    obj, sink, sent = turn('codex')
    obj._on_message({'id': 'unknown-request', 'method': method, 'params': {'threadId': 'thread-1'}})
    assert len(sent) == 1
    assert sent[0]['id'] == 'unknown-request' and sent[0]['error']['code'] == -32601
    assert 'result' not in sent[0]
    assert not obj._waiting() and sink.interactions == []


@pytest.mark.parametrize('engine', ['claude', 'codex'])
def test_cancel_releases_interactions(engine):
    obj, sink, sent = turn(engine)
    obj._hold('question', 'ask', {'method': 'ask', 'params': {}})
    obj._interrupt_query = lambda: None
    obj._interrupt_turn = lambda: None
    obj.interrupt()
    assert not obj._waiting() and sent[-1]['error']
    assert sink.interactions[-1][-1] == 'resolved'


@pytest.mark.parametrize('engine', ['claude', 'codex'])
def test_raw_loop_uses_fixed_window_without_delaying_control_events(monkeypatch, engine):
    import awb_node.team.runner as runner_mod

    monkeypatch.setattr(threading.Thread, 'start', lambda self: None)
    clock = [0.0]
    monkeypatch.setattr(runner_mod.time, 'monotonic', lambda: clock[0])
    cp = CP()
    sink = RawEventSink(cp, {**payload(), 'engine': engine})
    sent_at = []
    original = cp.post
    def post(path, body, **kwargs):
        sent_at.append(clock[0])
        return original(path, body, **kwargs)
    cp.post = post
    # A sparse live stream is slower than a network round-trip but much faster
    # than the flush window; a control interaction must bypass that window.
    schedule = [(0.00, 'first'), (0.02, 'a'), (0.04, 'b'), (0.06, 'c'),
                (0.08, 'd'), (0.11, 'e'), (0.12, 'interaction'), (0.13, 'tail'), (0.14, 'end')]
    class Wake:
        def wait(self, timeout=None):
            deadline = float('inf') if timeout is None else clock[0] + timeout
            if schedule and schedule[0][0] <= deadline:
                clock[0], item = schedule.pop(0)
                if item == 'interaction':
                    sink.interaction(1, 'ask', {'question': 'q'}, status='pending')
                else:
                    sink.raw_event({'type': 'team_run_finished' if item == 'end' else 'stream_event', 'text': item})
                return True
            if not schedule:
                sink._stop.set()
            else:
                clock[0] = deadline
            return False
        def clear(self): pass
        def set(self): pass
    sink._wake = Wake()
    sink._loop()
    batches = [body for path, body in cp.calls if path.endswith('/raw-events')]
    assert sent_at == pytest.approx([0.0, 0.1, 0.12, 0.14])
    assert [len(body['raw_events']) for body in batches] == [1, 4, 1, 2]
    assert batches[2]['interactions'][0]['request_id'] == 1
    assert [e['run_seq'] for body in batches for e in body['raw_events']] == list(range(1, 9))


@pytest.mark.parametrize('engine', ['claude', 'codex'])
@pytest.mark.parametrize('urgent_kind', ['raw', 'interaction'])
def test_acknowledged_urgent_does_not_keep_flushing_new_ordinary_output(monkeypatch, engine, urgent_kind):
    monkeypatch.setattr(threading.Thread, 'start', lambda self: None)
    cp = CP()
    sink = RawEventSink(cp, {**payload(), 'engine': engine})
    original = cp.post
    append_during_post = True

    def post(path, body, **kwargs):
        response = original(path, body, **kwargs)
        # Model a reader producing the next delta before each HTTP ACK returns.
        # Bound the producer so a regression fails deterministically, not by hanging.
        if append_during_post and len(cp.calls) <= 6:
            sink.raw_event({'type': 'stream_event', 'text': f'delta-{len(cp.calls)}'})
        return response

    cp.post = post
    if urgent_kind == 'raw':
        sink.raw_event({'type': 'control_response', 'response': {'request_id': 'question-1'}})
    else:
        sink.interaction('question-1', 'ask', {'question': 'q'}, status='pending')
    sink.flush(_one_batch=True)
    assert len(cp.calls) == 1, 'an acknowledged urgent item must not make later ordinary deltas urgent'
    assert not sink.drained()
    append_during_post = False
    sink.flush()
    assert sink.drained()
    events = [event for _, body in cp.calls for event in body['raw_events']]
    assert [event['run_seq'] for event in events] == list(range(1, len(events) + 1))
    if urgent_kind == 'raw':
        assert events[0]['event']['type'] == 'control_response'
    else:
        assert cp.calls[0][1]['interactions'][0]['request_id'] == 'question-1'
    sink._raw_buf.cleanup()
    sink._interaction_buf.cleanup()


def test_raw_sink_preserves_full_events_and_retries_same_seq():
    cp = CP()
    sink = RawEventSink(cp, payload())
    sink._stop.set()
    sink._wake.set()
    sink._thread.join(1)
    cp.fail = True
    sink.raw_event({'type': 'team_run_started'})
    sink.raw_event({'type': 'stream_event', 'data': 'x' * 40000})
    sink.flush()
    assert not sink.drained()
    cp.fail = False
    sink.close()
    events = cp.calls[-1][1]['raw_events']
    assert [e['run_seq'] for e in events] == [1, 2]
    assert len(events[1]['event']['data']) == 40000
    assert all(e['generation'] == 'gen-1' and e['created_at'].endswith('Z') for e in events)


@pytest.mark.parametrize('failed_batch', [1, 2])
def test_raw_backlog_over_cp_limit_drains_in_acknowledged_prefixes(failed_batch):
    class LimitedCP(CP):
        def __init__(self):
            super().__init__()
            self.attempts = []
            self.reject = True

        def post(self, path, body, **kwargs):
            assert body['generation'] == 'gen-1'
            assert len(body['raw_events']) <= 100 and len(body['interactions']) <= 100
            self.attempts.append(json.loads(json.dumps(body)))
            if self.reject and len(self.attempts) == failed_batch:
                raise RuntimeError('disconnected')
            return super().post(path, body, **kwargs)

    cp = LimitedCP()
    sink = RawEventSink(cp, payload())
    sink._stop.set()
    sink._wake.set()
    sink._thread.join(1)
    try:
        for index in range(2001):
            sink.raw_event({'type': 'stream_event', 'index': index})
        sink.flush()
        assert not sink.drained()
        assert sink._raw_buf[0]['run_seq'] == (failed_batch - 1) * 100 + 1
        failed = cp.attempts[-1]
        cp.reject = False
        sink.flush()
        assert sink.drained()
        assert cp.attempts[failed_batch] == failed
        events = [event for _, body in cp.calls for event in body['raw_events']]
        assert [event['run_seq'] for event in events] == list(range(1, 2002))
    finally:
        cp.reject = False
        sink.close()


def test_raw_batch_byte_budget_and_interactions_only_generation():
    cp = CP()
    sink = RawEventSink(cp, payload())
    sink._stop.set()
    sink._wake.set()
    sink._thread.join(1)
    try:
        for index in range(5):
            sink.raw_event({'type': 'stream_event', 'data': 'x' * 600000, 'index': index})
        sink.flush()
        assert len(cp.calls) == 5 and sink.drained()
        assert all(len(body['raw_events']) == 1 for _, body in cp.calls)
        sink.interaction(71, 'ask', {'method': 'ask'}, status='pending')
        sink.flush()
        assert cp.calls[-1][1]['raw_events'] == []
        assert cp.calls[-1][1]['generation'] == 'gen-1' and sink.drained()
    finally:
        sink.close()


@pytest.mark.parametrize(('engine', 'kind'), [
    ('claude', 'ask_user_question'),
    ('claude', 'plan_review'),
    ('codex', 'item/tool/requestUserInput'),
])
def test_raw_then_interaction_split_flush_always_sends_generation(engine, kind):
    cp = CP()
    sink = RawEventSink(cp, {**payload(), 'engine': engine})
    # 固定生产 reader 与后台 flush 可发生的交错，避免测试靠线程调度碰运气。
    sink._stop.set()
    sink._wake.set()
    sink._thread.join(1)
    obj, _, _ = turn(engine)
    obj.sink = sink
    request = {'id': 'native-question', 'method': 'approval/request' if engine == 'claude' else kind,
               'params': {'kind': kind}}
    try:
        obj._raw(request)
        sink.flush()
        assert sink.drained()
        obj._hold(request['id'], kind, request)
        sink.flush()
        assert sink.drained() and obj._waiting()
        assert len(cp.calls) == 2
        raw_batch, interaction_batch = [body for _, body in cp.calls]
        assert raw_batch['generation'] == interaction_batch['generation'] == 'gen-1'
        assert raw_batch['raw_events'][0]['event'] == request
        assert raw_batch['interactions'] == []
        assert interaction_batch['raw_events'] == []
        assert interaction_batch['interactions'] == [{'request_id': 'native-question', 'kind': kind,
                                                     'request': request, 'status': 'pending'}]
    finally:
        sink.close()


@pytest.mark.parametrize('engine', ['claude', 'codex'])
def test_production_run_wrapper_reports_start_raw_finish_then_complete(monkeypatch, engine):
    from awb_node.team import runner as mod

    cp = CP()
    data = {**payload(), 'engine': engine}
    req = TurnRequest(session_key='team-run-1', cwd='/w', model='m', prompt='p', brief='', env={},
                      mcp_servers={}, chat_id='chat-1')
    runner = SimpleNamespace(cp=cp, ccmgr=None, codex=None,
        gc=SimpleNamespace(enter=lambda *a: '/w', leave=lambda *a: None),
        store=SimpleNamespace(bind_usage_session=lambda *a: None),
        operator_for=lambda _: SimpleNamespace(id='op', personal_root='/op'),
        prepare_workspace=lambda *a: {'cwd': '/w', 'workspace': 'ws'},
        prepare_chat_temp_dir=lambda *a: '/op/tmp/chats/chat-1',
        capture_chat_files=lambda *a: None,
        create_session=lambda *a: 'node-session', admit_payer=lambda *a: None,
        build_scoped_request=lambda *a, **kw: req, record_usage=lambda *a: None)

    def make(engine, *, sink, **kwargs):
        def run():
            sink.session('sdk-actual')
            sink.raw_event({'type': 'assistant', 'uuid': 'real-sdk', 'content': 'x' * 40000})
            return TurnResult(session_id='sdk-actual', output='done')
        return SimpleNamespace(run=run)

    monkeypatch.setattr(mod, 'make_turn', make)
    execution = RunExecution(runner, data)
    execution.run()
    assert execution.status == 'finished'
    assert cp.calls[0][0].endswith('/claim')
    assert cp.calls[1][0].endswith('/start')
    assert cp.calls[1][1]['generation'] == 'gen-1'
    events = [event for path, body in cp.calls if path.endswith('/raw-events') for event in body['raw_events']]
    assert [e['run_seq'] for e in events] == list(range(1, len(events) + 1))
    assert events[0]['event']['type'] == 'team_run_started'
    assert events[-1]['event'] == {'type': 'team_run_finished', 'status': 'completed'}
    assert cp.calls[-1][0].endswith('/complete') and cp.calls[-1][1]['generation'] == 'gen-1'
    assert not any(path.endswith('/messages') for path, _ in cp.calls)


def test_files_scope_rejects_other_chat_and_traversal(tmp_path):
    op = SimpleNamespace(personal_root=tmp_path / 'op')
    root = op.personal_root / 'tmp' / 'chats' / 'chat-1'
    root.mkdir(parents=True)
    claims = {'chat_id': 'chat-1', 'scope': 'chat_files', 'root': str(root)}
    assert chat_files_root(op, claims) == root
    assert chat_file_target(root, 'answer.txt') == root / 'answer.txt'
    for path in ('../other/secret', str(root.parent / 'chat-2' / 'answer.txt')):
        with pytest.raises(ValueError):
            chat_file_target(root, path)
    with pytest.raises(ValueError):
        chat_files_root(op, {**claims, 'root': str(root.parent / 'chat-2')})


def test_persistent_reply_ack_uses_engine_id_and_rejects_stale(tmp_path):
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(data_dir=tmp_path), store=None, ccmgr=None, codex=None, credential='')
    runner.cp = SimpleNamespace(post=lambda *a: {"allowed": True})
    calls = []
    execution = SimpleNamespace(payload=payload(), turn=SimpleNamespace(
        reply=lambda native_id, response: calls.append((native_id, response)) or {'session_id': 'sdk'}),
        sink=SimpleNamespace(flush=lambda: None))
    runner.executions['run-1'] = execution
    envelope = {'command_id': 'command-1', 'run_id': 'run-1', 'chat_id': 'chat-1', 'generation': 'gen-1',
        'revision': 3, 'command': {'type': 'reply', 'request_id': 'client-id', 'engine_request_id': 17,
                                  'response': {'answers': {}}}}
    runner._chat_command(envelope)
    assert calls == [(17, {'answers': {}})]
    restarted = TeamRunner(resources=lambda: None, settings=SimpleNamespace(data_dir=tmp_path), store=None, ccmgr=None, codex=None, credential='')
    assert restarted._command_results['command-1']['status'] == 'completed'
    runner._chat_command({**envelope, 'command_id': 'command-2', 'generation': 'old'})
    assert runner._command_results['command-2']['status'] == 'failed' and len(calls) == 1


def test_download_production_dependencies_accept_only_scoped_ticket(monkeypatch, tmp_path):
    # 直接编译生产嵌套依赖及route函数，替身仅代替store/router与签名后的声明。
    # 不创建整台节点，避免启动daemon/数据库；依赖主体一字不改。
    import ast
    from fastapi import Depends, Header, HTTPException, Query, Request
    from fastapi.responses import StreamingResponse
    from starlette.testclient import TestClient
    from fastapi import FastAPI
    from awb_common.auth import extract_bearer
    from awb_common.node_tokens import NodeTokenError
    from awb_common.store.types import AuthContext
    from awb_node.team import chat_files
    from urllib.parse import quote

    source = Path(__file__).parents[1] / 'execution-node' / 'awb_node' / 'app.py'
    tree = ast.parse(source.read_text(encoding='utf-8'))
    functions = {node.name: node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)}
    for name in ('download_auth', 'fs_download', 'workspace_auth'):
        assert name in functions
    root = tmp_path / 'op' / 'tmp' / 'chats' / 'chat-1'
    root.mkdir(parents=True)
    output = root / 'output.txt'
    output.write_text('safe result', encoding='utf-8')
    claims = {'sub': 'employee', 'actor': 'viewer', 'assignment_revision': 1, 'session_epoch': 1,
              'scope': 'chat_files', 'chat_id': 'chat-1', 'root': str(root)}
    op = SimpleNamespace(active=True, personal_root=root.parents[2], unix_uid=30003)

    def reject(*args, **kwargs):
        raise HTTPException(401)

    def verify(token, **kwargs):
        if token != 'chat-ticket':
            raise NodeTokenError('invalid')
        return claims

    class RpcError(Exception):
        def __init__(self, message, code, status):
            self.message, self.code, self.http_status = message, code, status

    class FsError(Exception):
        def __init__(self, message, code):
            self.message, self.code = message, code

    from fastapi.responses import JSONResponse
    namespace = dict(Request=Request, Header=Header, Depends=Depends, Query=Query, Any=object,
        AuthContext=AuthContext, extract_bearer=extract_bearer, NodeTokenError=NodeTokenError,
        HTTPException=HTTPException, verifier=SimpleNamespace(verify_chat_files_token=verify), node_id='node',
        store=SimpleNamespace(get_operator=lambda _: op),
        projections=SimpleNamespace(revision=lambda _: 1, epoch=lambda _: 1),
        _execution_auth=reject, RpcError=RpcError, fsmod=SimpleNamespace(FsError=FsError),
        StreamingResponse=StreamingResponse, quote=quote, JSONResponse=JSONResponse,
        _error=lambda error: JSONResponse({'code': error.code}, status_code=error.http_status))
    for name in ('workspace_auth', 'download_auth', 'fs_download'):
        node = functions[name]
        node.decorator_list = []
        exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), 'exec'), namespace)
    app = FastAPI()
    app.get('/fs/download')(namespace['fs_download'])

    @app.post('/rpc')
    def rpc(ctx=Depends(namespace['workspace_auth'])):
        return {'bad': True}

    def stream(root_, path, *, owner_uid):
        assert owner_uid == op.unix_uid
        target = chat_file_target(root_, path)
        return target.open('rb'), target.stat().st_size, target.name

    monkeypatch.setattr(chat_files, 'open_chat_file', stream)
    client = TestClient(app)
    headers = {'Authorization': 'Bearer chat-ticket'}
    assert client.get('/fs/download', params={'path': 'output.txt'}, headers=headers).content == b'safe result'
    assert client.post('/rpc', json={}, headers=headers).status_code == 401
    for params in ({'path': '../chat-2/secret'}, {'path': 'output.txt', 'workspace': 'all'}):
        assert client.get('/fs/download', params=params, headers=headers).status_code == 403


def test_savepoint_capture_preserves_dirty_workspace_and_restores_registered_chat(monkeypatch, tmp_path):
    import subprocess
    from awb_node.git import savepoints

    root = tmp_path / 'work'
    root.mkdir()
    subprocess.run(['git', 'init', str(root)], check=True, capture_output=True)
    op = SimpleNamespace(personal_root=tmp_path / 'operator', unix_uid=None, unix_gid=None)
    monkeypatch.setattr(savepoints, '_identity', lambda _: (None, None))
    dirty = root / 'dirty.txt'
    dirty.write_text('before dirty', encoding='utf-8')
    snapshot = TeamRunner.capture_chat_files(op, str(root), payload(), 'turn-start')
    assert dirty.read_text(encoding='utf-8') == 'before dirty'
    dirty.write_text('after change', encoding='utf-8')
    (root / 'new.txt').write_text('new', encoding='utf-8')
    anchor = {'run_id': 'run-1', 'file_snapshot': snapshot}
    TeamRunner.restore_chat_files(op, str(root), payload(), anchor)
    # 通过相同的git文本路径读回，兼容本机Esafenet对git写入文件的透明加密。
    restored = subprocess.run(['git', '-C', str(root), 'hash-object', str(dirty)],
                              check=True, capture_output=True).stdout.strip()
    expected = subprocess.run(['git', '-C', str(root), 'rev-parse', snapshot['commit'] + ':dirty.txt'],
                              check=True, capture_output=True).stdout.strip()
    assert restored == expected
    assert not (root / 'new.txt').exists()
    with pytest.raises(EngineError):
        TeamRunner.restore_chat_files(op, str(root), {**payload(), 'chat_id': 'other'}, anchor)


def test_codex_only_owned_descendants_are_raw_and_do_not_finish_root():
    obj, sink, sent = turn('codex')
    obj._on_message({'method': 'thread/started', 'params': {'thread': {'id': 'child', 'source': {
        'subAgent': {'thread_spawn': {'parent_thread_id': 'thread-1'}}}}}})
    obj._on_message({'method': 'thread/started', 'params': {'thread': {'id': 'stranger', 'source': {
        'subAgent': {'thread_spawn': {'parent_thread_id': 'someone-else'}}}}}})
    obj._on_message({'method': 'item/completed', 'params': {'threadId': 'child', 'item': {
        'type': 'collabAgentToolCall', 'tool': 'spawnAgent', 'receiverThreadIds': ['grandchild']}}})
    obj._on_message({'method': 'item/agentMessage/delta', 'params': {'threadId': 'grandchild', 'delta': 'child text'}})
    obj._on_message({'method': 'thread/tokenUsage/updated', 'params': {'threadId': 'child',
        'tokenUsage': {'last': {'inputTokens': 500, 'outputTokens': 200}}}})
    obj._on_message({'method': 'turn/completed', 'params': {'threadId': 'grandchild',
        'turn': {'id': 'child-turn', 'status': 'completed'}}})
    obj._on_message({'method': 'item/agentMessage/delta', 'params': {'threadId': 'stranger', 'delta': 'secret'}})
    assert obj._descendants == {'child', 'grandchild'}
    assert not obj._done.is_set()
    assert 'child text' in json.dumps(sink.raw) and 'secret' not in json.dumps(sink.raw)


@pytest.mark.parametrize('phase', ['item/started', 'item/completed'])
def test_codex_v2_lineage_and_spawn_activity_keep_foreign_threads_out(phase):
    obj, sink, sent = turn('codex')
    obj._on_message({'method': 'thread/started', 'params': {'thread': {
        'id': 'v2-child', 'parentThreadId': 'thread-1'}}})
    obj._on_message({'method': phase, 'params': {'threadId': 'v2-child', 'item': {
        'id': 'spawn', 'type': 'subAgentActivity', 'kind': 'started', 'agentThreadId': 'v2-grandchild'}}})
    obj._on_message({'method': 'item/agentMessage/delta', 'params': {
        'threadId': 'v2-grandchild', 'delta': 'owned child output'}})
    obj._on_message({'method': 'thread/started', 'params': {'thread': {
        'id': 'foreign-child', 'parentThreadId': 'foreign-root'}}})
    obj._on_message({'method': phase, 'params': {'threadId': 'foreign-root', 'item': {
        'id': 'foreign-spawn', 'type': 'subAgentActivity', 'kind': 'started', 'agentThreadId': 'foreign-grandchild'}}})
    obj._on_message({'method': phase, 'params': {'threadId': 'v2-child', 'item': {
        'id': 'not-spawn', 'type': 'subAgentActivity', 'kind': 'completed', 'agentThreadId': 'unclaimed'}}})
    obj._on_message({'method': 'item/agentMessage/delta', 'params': {
        'threadId': 'foreign-grandchild', 'delta': 'foreign secret'}})
    obj._on_message({'method': 'turn/completed', 'params': {'threadId': 'v2-grandchild',
        'turn': {'id': 'child-turn', 'status': 'completed'}}})
    assert obj._descendants == {'v2-child', 'v2-grandchild'}
    assert not obj._done.is_set()
    assert 'owned child output' in json.dumps(sink.raw) and 'foreign secret' not in json.dumps(sink.raw)


@pytest.mark.parametrize('unsafe', ['foreign-owner', 'hardlink'])
def test_chat_file_fstat_rejects_foreign_owner_or_hardlink(monkeypatch, unsafe):
    import os
    import stat
    from awb_node.team import chat_files

    # 执行生产 fd 校验分支；真实 POSIX open/chown 在下面的 L2 用例覆盖。
    root = Path('/chat')
    monkeypatch.setattr(chat_files, 'chat_file_target', lambda root_, path: Path('/chat/result.txt'))
    closed = []
    fake_os = SimpleNamespace(**{**vars(os), 'name': 'posix', 'O_NONBLOCK': getattr(os, 'O_NONBLOCK', 0),
        'open': lambda *a, **kw: 70, 'close': closed.append,
        'fstat': lambda _: SimpleNamespace(st_mode=stat.S_IFREG | 0o600,
            st_uid=30004 if unsafe == 'foreign-owner' else 30003,
            st_nlink=2 if unsafe == 'hardlink' else 1, st_size=10)})
    monkeypatch.setattr(chat_files, 'os', fake_os)
    with pytest.raises(ValueError, match='owner or link count'):
        chat_files.open_chat_file(root, 'result.txt', owner_uid=30003)
    assert closed


@pytest.mark.skipif(__import__('os').name != 'posix', reason='L2: requires POSIX directory fds and file ownership')
def test_chat_file_real_posix_owner_and_hardlink_scope(tmp_path):
    import os
    from awb_node.team.chat_files import open_chat_file

    root = tmp_path / 'chat'
    root.mkdir()
    target = root / 'result.bin'
    target.write_bytes(b'operator-owned')
    uid = os.getuid()
    stream, size, _ = open_chat_file(root, target.name, owner_uid=uid)
    with stream:
        assert stream.read() == b'operator-owned' and size == len(b'operator-owned')
    with pytest.raises(ValueError, match='owner or link count'):
        open_chat_file(root, target.name, owner_uid=uid + 1)
    os.link(target, root / 'hardlink.bin')
    with pytest.raises(ValueError, match='owner or link count'):
        open_chat_file(root, 'hardlink.bin', owner_uid=uid)


def test_media_mapping_precedes_unmodified_native_frame(monkeypatch):
    from awb_node.team import media

    obj, sink, sent = turn()
    frame = {'type': 'user', 'message': {'content': [{'type': 'tool_result', 'path': 'image.png'}]}}
    mapped = {'type': 'team_media', 'source_path': 'image.png', 'path': '/op/tmp/chats/chat-1/media.png'}
    monkeypatch.setattr(media, 'publish_media', lambda *a, **kw: [mapped])
    obj._raw(frame)
    assert sink.raw == [('inbound', mapped), ('inbound', frame)]


@pytest.mark.parametrize('kind', ['edit_resend', 'rollback', 'fork'])
def test_controls_stop_all_chat_runs_but_fork_keeps_source(monkeypatch, tmp_path, kind):
    from awb_node.team import runner as mod

    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(data_dir=tmp_path), store=None, ccmgr=None, codex=None, credential='')
    runner.cp = SimpleNamespace(post=lambda *a: {"allowed": True})
    actions = []

    class Execution:
        def __init__(self, run_id):
            self.payload = {**payload(), 'run_id': run_id}
            self.live = True
            self.sink = None

        def is_alive(self):
            return self.live

        def cancel(self):
            self.live = False
            actions.append(('cancel', self.payload['run_id']))

    runner.executions = {'run-1': Execution('run-1'), 'run-2': Execution('run-2')}
    runner.operator_for = lambda _: SimpleNamespace(personal_root='/op')
    runner.prepare_workspace = lambda *a, **k: {'cwd': '/w'}
    runner.build_scoped_request = lambda *a, **kw: TurnRequest(session_key='original', cwd='/w', model='m',
        prompt='no resend', brief='', env={}, mcp_servers={})
    monkeypatch.setattr(mod, 'make_turn', lambda *a, **kw: SimpleNamespace(
        control=lambda command: actions.append(('control', kw['req'].session_key)) or {'session_id': 'source'}))
    if kind == 'fork':
        from awb_node.team import fork_workspace
        monkeypatch.setattr(fork_workspace, 'prepare_fork_workspace', lambda **kwargs: {
            'cwd': '/target-workspace', 'workspace': 'target', 'file_state': 'snapshot',
            'workspace_spec': {'type': 'scratch', 'workspace': 'target'}})
        runner.prepare_chat_temp_dir = lambda *a: '/op/tmp/chats/target-chat'
    runner._chat_command({'command_id': 'command', 'run_id': 'run-1', 'chat_id': 'chat-1', 'generation': 'gen-1',
        'revision': 3, 'command': {'type': kind, 'anchor': {}, 'target_chat_id': 'target-chat'}})
    assert runner._command_results['command']['status'] == 'completed', runner._command_results['command']
    assert actions[-1] == ('control', 'team-control-command')
    cancellations = [run_id for action, run_id in actions if action == 'cancel']
    assert cancellations == ([] if kind == 'fork' else ['run-1', 'run-2'])
    if kind == 'fork':
        assert runner._command_results['command']['result']['work_dir'] == '/target-workspace'
        assert runner._command_results['command']['result']['file_state'] == 'snapshot'


@pytest.mark.parametrize('engine', ['claude', 'codex'])
@pytest.mark.parametrize('capture_fails', [False, True])
def test_run_reports_actual_end_snapshot_or_failure(monkeypatch, engine, capture_fails):
    from awb_node.team import runner as mod

    cp = CP()
    data = {**payload(), 'engine': engine}
    req = TurnRequest(session_key='run', cwd='/w', model='m', prompt='p', brief='', env={}, mcp_servers={})
    start = {'session_id': 'team-chat-chat-1', 'commit': 'start-sha', 'run_id': 'run-1'}
    end = {**start, 'commit': 'end-sha'}

    def capture(op, cwd, payload_, kind):
        if kind == 'after-edit':
            if capture_fails:
                raise EngineError('snapshot failed', 'snapshot_failed')
            return end
        return start

    runner = SimpleNamespace(cp=cp, ccmgr=None, codex=None,
        gc=SimpleNamespace(enter=lambda *a: '/w', leave=lambda *a: None),
        store=SimpleNamespace(bind_usage_session=lambda *a: None), operator_for=lambda _: SimpleNamespace(personal_root='/op'),
        prepare_workspace=lambda *a: {'cwd': '/w', 'workspace': 'ws'},
        prepare_chat_temp_dir=lambda *a: '/op/tmp/chats/chat-1', capture_chat_files=capture,
        create_session=lambda *a: 'node', admit_payer=lambda *a: None,
        build_scoped_request=lambda *a, **kw: req, record_usage=lambda *a: None)
    monkeypatch.setattr(mod, 'make_turn', lambda *a, **kw: SimpleNamespace(
        run=lambda: TurnResult(output='done', session_id='actual')))
    RunExecution(runner, data).run()
    assert cp.calls[1][1]['file_snapshot'] == start
    assert cp.calls[-1][0].endswith('/fail' if capture_fails else '/complete')
    assert cp.calls[-1][1]['file_snapshot_end'] == (None if capture_fails else end)


@pytest.mark.parametrize('engine', ['claude', 'codex'])
def test_after_rollback_restores_end_snapshot_for_both_engines(monkeypatch, tmp_path, engine):
    from awb_node.team import runner as mod

    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(data_dir=tmp_path), store=None, ccmgr=None, codex=None, credential='')
    runner.cp = SimpleNamespace(post=lambda *a: {"allowed": True})
    runner.operator_for = lambda _: SimpleNamespace(personal_root='/op')
    runner.prepare_workspace = lambda *a, **k: {'cwd': '/w'}
    runner.build_scoped_request = lambda *a, **kw: TurnRequest(session_key='run', cwd='/w', model='m',
        prompt='', brief='', env={}, mcp_servers={})
    snapshot = {'session_id': 'team-chat-chat-1', 'commit': 'end', 'run_id': 'run-1'}
    restored = []
    runner.restore_chat_files = lambda op, cwd, payload_, anchor: restored.append(anchor) or True
    monkeypatch.setattr(mod, 'make_turn', lambda *a, **kw: SimpleNamespace(control=lambda c: {'session_id': 'actual'}))
    runner._chat_command({'command_id': 'after', 'run_id': 'run-1', 'chat_id': 'chat-1', 'generation': 'gen-1',
        'revision': 3, 'command': {'type': 'rollback', 'run': {**payload(), 'engine': engine},
                                  'anchor': {'mode': 'after', 'file_snapshot': snapshot}}})
    assert runner._command_results['after']['status'] == 'completed'
    assert restored[0]['mode'] == 'after' and restored[0]['file_snapshot'] == snapshot
    assert runner._command_results['after']['result']['files_restored'] is True


def test_missing_git_snapshot_is_rejected_and_non_git_is_explicit(monkeypatch):
    from awb_node.git import savepoints

    monkeypatch.setattr(savepoints, 'list_savepoints', lambda *a: [])
    with pytest.raises(EngineError, match='requires a registered'):
        TeamRunner.restore_chat_files(SimpleNamespace(), '/w', payload(), {'mode': 'after'})
    def non_git(*args):
        raise savepoints.SavepointError('not git', 'not_a_git_repo')
    monkeypatch.setattr(savepoints, 'list_savepoints', non_git)
    assert TeamRunner.restore_chat_files(SimpleNamespace(), '/w', payload(), {'mode': 'after'}) is False


def test_control_uses_current_cp_generation_for_retained_ancestor_run(monkeypatch, tmp_path):
    from awb_node.team import runner as mod

    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(data_dir=tmp_path), store=None, ccmgr=None, codex=None, credential='')
    runner.cp = SimpleNamespace(post=lambda *a: {"allowed": True})
    ancestor = SimpleNamespace(payload=payload(), sink=None, is_alive=lambda: False)
    runner.executions['run-1'] = ancestor
    runner.operator_for = lambda _: SimpleNamespace(personal_root='/op')
    runner.prepare_workspace = lambda *a, **k: {'cwd': '/w'}
    runner.build_scoped_request = lambda *a, **kw: TurnRequest(session_key='run', cwd='/w', model='m',
        prompt='', brief='', env={}, mcp_servers={})
    monkeypatch.setattr(mod, 'make_turn', lambda *a, **kw: SimpleNamespace(control=lambda c: {'session_id': 'actual'}))
    canonical = {**payload(), 'generation': 'current-gen', 'chat_revision': 4}
    runner._chat_command({'command_id': 'ancestor-control', 'run_id': 'run-1', 'chat_id': 'chat-1',
        'generation': 'current-gen', 'revision': 4,
        'command': {'type': 'rollback', 'run': canonical, 'anchor': {'mode': 'before'}}})
    assert runner._command_results['ancestor-control']['status'] == 'completed'
    assert ancestor.payload['generation'] == 'gen-1'


def test_explicit_claude_fork_keeps_resume_across_workspace_change(monkeypatch, tmp_path):
    from awb_node.session import operator_path

    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(data_dir=tmp_path), store=None, ccmgr=None, codex=None, credential='')
    monkeypatch.setattr(operator_path, 'resolve_operator_path', lambda *a, **kw: '/bin')
    monkeypatch.setattr(runner, 'resolve_model', lambda *a: 'm')
    monkeypatch.setattr(runner, '_claude_options', lambda: {})
    anchor = {'session_id': 'source-sdk', 'assistant_uuid': 'selected-assistant', 'fork_session': True}
    data = {**payload(), 'prompt': 'RESUMED', 'fresh_prompt': 'FRESH',
        'builtin_tools': {'ssh': False, 'docs': False},
        'resume': {'session_id': 'source-sdk', 'work_dir': '/source-work', 'resume_anchor': anchor}}
    request = runner.build_turn_request(SimpleNamespace(), data, cwd='/target-work', node_session_id='target', ssh=None)
    assert request.resume_id == 'source-sdk' and request.prompt == 'RESUMED'
    assert request.resume_anchor == anchor and request.cwd == '/target-work'


def test_snapshot_mode_matches_registered_turn_start_or_end(monkeypatch, tmp_path):
    from awb_node.git import savepoints

    snapshots = [
        {'commit': 'start-sha', 'anchor': 'run-1', 'kind': 'turn-start'},
        {'commit': 'end-sha', 'anchor': 'run-1', 'kind': 'after-edit'},
    ]
    monkeypatch.setattr(savepoints, 'list_savepoints', lambda *a: snapshots)
    monkeypatch.setattr(savepoints, 'capture', lambda *a, **kw: None)
    restored = []
    monkeypatch.setattr(savepoints, 'restore_paths', lambda *a, **kw: restored.append(kw['target_commit']))
    for mode, commit in [('before', 'start-sha'), ('after', 'end-sha')]:
        snapshot = {'session_id': 'team-chat-chat-1', 'run_id': 'run-1', 'commit': commit}
        assert TeamRunner.restore_chat_files(SimpleNamespace(), '/w', payload(),
            {'run_id': 'run-1', 'mode': mode, 'file_snapshot': snapshot}) is True
        with pytest.raises(EngineError, match='not registered'):
            TeamRunner.restore_chat_files(SimpleNamespace(), '/w', payload(),
                {'run_id': 'run-1', 'mode': 'after' if mode == 'before' else 'before', 'file_snapshot': snapshot})
    assert restored == ['start-sha', 'end-sha']


@pytest.mark.parametrize('assistant', [None, 'assistant-before-target'])
@pytest.mark.parametrize('mode', ['before', 'after'])
def test_claude_idle_control_separates_user_checkpoint_from_resume_anchor(monkeypatch, assistant, mode):
    from awb_node.team import engines

    obj, sink, sent = turn()
    obj.req.chat_id = None
    calls = []
    obj.ccmgr = SimpleNamespace(ensure_daemon=lambda _: '/socket')
    monkeypatch.setattr(engines.socket, 'AF_UNIX', 1, raising=False)
    monkeypatch.setattr(engines.socket, 'socket', lambda *a: SimpleNamespace(connect=lambda _: None, close=lambda: None))
    monkeypatch.setattr(obj, '_reader', lambda: None)

    def call(method, params, *args):
        calls.append((method, params))
        return {'canRewind': True} if method == 'query/rewindFiles' else {}

    obj._call = call
    result = obj.control({'type': 'rollback', 'anchor': {'session_id': 'sdk-source', 'mode': mode,
        'user_uuid': 'target-user', 'assistant_uuid': assistant}})
    start = next(params for method, params in calls if method == 'query/start')
    rewinds = [params for method, params in calls if method == 'query/rewindFiles']
    assert start['extraOptions']['enableFileCheckpointing'] is True
    assert 'resumeSessionAt' not in start
    assert bool(rewinds) is (mode == 'before')
    if rewinds:
        assert rewinds[0]['userUuid'] == 'target-user'
    assert result['session_id'] == 'sdk-source'
    assert result['resume_anchor']['assistant_uuid'] == assistant
    assert result['resume_anchor']['fresh'] is (assistant is None)
    assert not any(method == 'query/send' for method, params in calls)


@pytest.mark.parametrize(('first', 'archived'), [(False, False), (True, False), (False, True)])
def test_codex_idle_control_uses_exact_native_turn_boundary(monkeypatch, first, archived):
    from websockets.sync import client

    obj, sink, sent = turn('codex')
    obj.req.chat_id = None
    calls = []
    obj.codex = SimpleNamespace(ensure_daemon=lambda _: None, control_socket=lambda _: '/socket')

    class Connection:
        def __enter__(self):
            return self
        def __exit__(self, *args):
            pass

    monkeypatch.setattr(client, 'unix_connect', lambda *a, **kw: Connection())
    monkeypatch.setattr(obj, '_reader', lambda: None)
    def call(method, params, *args):
        calls.append((method, params))
        if archived and method == 'thread/fork' and not any(m == 'thread/unarchive' for m, _ in calls):
            raise EngineError("session source is archived", "resume_invalid")
        if method == 'thread/unarchive':
            raise EngineError("already restored", "agent_error.unknown")
        return {'thread': {'id': 'actual-new-thread'}} if method.startswith('thread/') else {}
    obj._call = call
    anchor = {'session_id': 'source', **({'thread_start': True} if first else {'turn_id': 'completed-before-target'})}
    result = obj.control({'type': 'rollback', 'anchor': anchor})
    native = [(method, params) for method, params in calls if method.startswith('thread/')]
    if first:
        assert native[0][0] == 'thread/start'
    else:
        expected = [('thread/fork', {'threadId': 'source', 'lastTurnId': 'completed-before-target',
                                         'excludeTurns': True, 'cwd': '/w'})]
        assert native == (expected + [('thread/unarchive', {'threadId': 'source'})] + expected if archived else expected)
    assert result['session_id'] == 'actual-new-thread'
    assert not any(method == 'turn/start' for method, params in calls)


class PlanAppServer:
    """双向 JSON transport；run()、RPC correlation 和 reader 均走生产实现。"""
    def __init__(self):
        self.incoming = queue.Queue()
        self.started = queue.Queue()
        self.sent = []
        self.next_turn = 0
        self.eager_frames = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.incoming.put(None)

    def recv(self):
        while True:
            value = self.incoming.get(timeout=5)
            if value is None:
                raise EOFError('closed')
            if isinstance(value, threading.Event):
                value.set()
                continue
            return value

    def send(self, raw):
        msg = json.loads(raw)
        self.sent.append(msg)
        method = msg.get('method')
        if 'id' not in msg or not method:
            return
        result = {}
        if method in ('thread/start', 'thread/resume'):
            result = {'thread': {'id': 'thread-1'}}
        elif method == 'turn/start':
            self.next_turn += 1
            result = {'turn': {'id': f'turn-{self.next_turn}'}}
        self.incoming.put(json.dumps({'id': msg['id'], 'result': result}))
        if method == 'turn/start':
            self.note('turn/started', turn=result['turn'])
            for frame in self.eager_frames:
                self.incoming.put(json.dumps(frame))
            self.started.put(msg)

    def note(self, method, *, thread='thread-1', **params):
        frame = {'method': method, 'params': ({'thread': thread, **params} if isinstance(thread, dict)
                                             else {'threadId': thread, **params})}
        self.incoming.put(json.dumps(frame))
        return frame

    def drain(self):
        reached = threading.Event()
        self.incoming.put(reached)
        assert reached.wait(3), 'reader did not drain transport'

    def complete(self, number=1, *, plan=None, text=None, status='completed', thread='thread-1'):
        tid = f'turn-{number}'
        if plan is not None:
            self.note('item/completed', thread=thread, turnId=tid,
                      item={'id': f'plan-{number}', 'type': 'plan', 'text': plan})
        if text is not None:
            self.note('item/completed', thread=thread, turnId=tid,
                      item={'id': f'message-{number}', 'type': 'agentMessage', 'text': text})
        self.note('turn/completed', thread=thread, turn={'id': tid, 'status': status})
        self.drain()


@pytest.fixture
def codex_plan_run(monkeypatch):
    from websockets.sync import client

    runs = []

    def start(*, resume=False, eager_frames=()):
        req = TurnRequest(session_key='team-plan', cwd='/w', model='m', prompt='original task', brief='BRIEF',
                          env={}, mcp_servers={}, chat_id='chat-1', resume_id='thread-1' if resume else None)
        sink = Sink()
        server = PlanAppServer()
        server.eager_frames = eager_frames
        monkeypatch.setattr(client, 'unix_connect', lambda *a, **kw: server)
        obj = CodexTurn(codex=SimpleNamespace(ensure_daemon=lambda _: None, control_socket=lambda _: '/socket',
                                              retry_notice_reader=lambda _op, _thread, turn: SimpleNamespace(
                                                  turn=turn, read=lambda: None)),
                        operator=SimpleNamespace(id='op'), req=req, sink=sink, shell_env={})
        results = []
        worker = threading.Thread(target=lambda: results.append(obj.run()), daemon=True)
        runs.append((obj, worker))
        worker.start()
        server.started.get(timeout=3)
        server.drain()
        return obj, sink, server, worker, results

    yield start
    for obj, worker in runs:
        if worker.is_alive():
            obj.interrupt()
        worker.join(4)
        assert not worker.is_alive(), 'product run remained blocked'


def host_plan(sink):
    return next(value for value in reversed(sink.interactions) if value[1] == 'plan_review' and value[3] == 'pending')


@pytest.mark.parametrize('edited', [None, 'edited plan'])
def test_codex_host_plan_approve_runs_real_second_turn(codex_plan_run, edited):
    obj, sink, server, worker, results = codex_plan_run(resume=True)
    original = server.note('item/completed', turnId='turn-1',
                           item={'id': 'p', 'type': 'plan', 'text': 'full plan', 'extra': 'preserved'})
    server.note('thread/tokenUsage/updated', turnId='turn-1', tokenUsage={'last': {
        'inputTokens': 30, 'cachedInputTokens': 10, 'cacheWriteInputTokens': 2, 'outputTokens': 7}})
    server.complete()
    rid, kind, request, _ = host_plan(sink)
    assert isinstance(rid, str) and rid.startswith('team-host:')
    assert request['type'] == 'team_interaction_request' and 'method' not in request and 'id' not in request
    assert request['params']['plan'] == 'full plan'
    assert obj._waiting() and worker.is_alive() and not results and not obj._done.is_set()
    assert ('inbound', original) in sink.raw
    obj._last_activity = obj._turn_started_at = -1000000000
    assert obj._stalled() is None
    # CP 的交互持久化与 raw SDK completed 独立，桌面离线时也保留 pending。
    cp = CP()
    persisted = RawEventSink(cp, {**payload(), 'engine': 'codex'})
    persisted._stop.set()
    persisted._wake.set()
    persisted._thread.join(1)
    try:
        persisted.interaction(rid, kind, request, status='pending')
        persisted.flush()
        assert cp.calls[-1][1]['interactions'][0]['request'] == request
    finally:
        persisted.close()
    # 重放完整原生完成/用量帧不能再次审批或加账。
    server.note('thread/tokenUsage/updated', turnId='turn-1', tokenUsage={'last': {'inputTokens': 30,
                'cachedInputTokens': 10, 'cacheWriteInputTokens': 2, 'outputTokens': 7}})
    server.complete()
    assert len(sink.interactions) == 1
    obj.reply(rid, {'kind': 'plan_review', 'behavior': 'allow', 'editedPlan': edited})
    second = server.started.get(timeout=3)
    assert second['params']['threadId'] == 'thread-1'
    expected = 'Implement the plan.' + (f' Follow this revised plan:\n\n{edited}' if edited else '')
    assert second['params']['input'] == [{'type': 'text', 'text': expected}]
    assert second['params']['collaborationMode'] == {'mode': 'default', 'settings': {
        'model': 'm', 'reasoning_effort': None, 'developer_instructions': None}}
    server.note('thread/tokenUsage/updated', turnId='turn-2', tokenUsage={'last': {'inputTokens': 40,
                'cachedInputTokens': 4, 'cacheWriteInputTokens': 3, 'outputTokens': 9}})
    server.note('thread/tokenUsage/updated', turnId='turn-2', tokenUsage={'last': {'inputTokens': 40,
                'cachedInputTokens': 4, 'cacheWriteInputTokens': 3, 'outputTokens': 9}})
    server.complete(2, text='implemented')
    worker.join(3)
    assert len(results) == 1 and results[0].output == 'implemented'
    assert [v[3] for v in sink.interactions] == ['pending', 'resolved']
    assert not any(frame.get('id') == rid for frame in server.sent)
    for frame in server.sent:
        if frame.get('method') in ('turn/start', 'thread/resume'):
            tapped = {**frame, 'params': {key: value for key, value in frame['params'].items() if key != 'config'}}
            assert ('outbound', tapped) in sink.raw
            assert any(direction == 'inbound' and event.get('id') == frame['id'] for direction, event in sink.raw)
    thread = next(f for f in server.sent if f.get('method') == 'thread/resume')
    assert thread['params']['approvalPolicy'] == 'never' and thread['params']['sandbox'] == 'danger-full-access'
    assert thread['params']['developerInstructions'] == 'BRIEF'
    with pytest.raises(EngineError, match='no longer pending'):
        obj.reply(rid, {'kind': 'plan_review', 'behavior': 'allow'})


def test_codex_host_plan_revision_reapproves_then_implements(codex_plan_run):
    obj, sink, server, worker, results = codex_plan_run()
    server.complete(plan='first plan')
    rid = host_plan(sink)[0]
    obj.reply(rid, {'kind': 'plan_review', 'behavior': 'deny', 'reason': 'change storage'})
    revision = server.started.get(timeout=3)
    assert revision['params']['input'] == [{'type': 'text', 'text': 'change storage'}]
    assert revision['params']['collaborationMode']['mode'] == 'plan'
    server.complete(2, plan='revised plan')
    revised_id, _, revised, _ = host_plan(sink)
    assert revised_id != rid and revised['params']['plan'] == 'revised plan'
    assert worker.is_alive() and not results
    obj.reply(revised_id, {'kind': 'plan_review', 'behavior': 'allow'})
    implementation = server.started.get(timeout=3)
    assert implementation['params']['collaborationMode']['mode'] == 'default'
    server.complete(3, text='done')
    worker.join(3)
    assert len(results) == 1 and results[0].output == 'done'
    assert all(f['params']['threadId'] == 'thread-1' for f in server.sent if f.get('method') == 'turn/start')
    assert [v[3] for v in sink.interactions] == ['pending', 'resolved', 'pending', 'resolved']


@pytest.mark.parametrize('decision', [
    {'behavior': 'deny'}, {'behavior': 'deny', 'reason': 'user_rejected'},
    {'behavior': 'deny', 'reason': 'system reason', 'dismissed': True},
])
def test_codex_host_plan_cancel_does_not_continue(codex_plan_run, decision):
    obj, sink, server, worker, results = codex_plan_run()
    server.complete(plan='proposal')
    rid = host_plan(sink)[0]
    obj.reply(rid, {'kind': 'plan_review', **decision})
    worker.join(3)
    assert len(results) == 1 and server.next_turn == 1
    assert not obj._waiting() and sink.interactions[-1][3] == 'resolved'
    assert not any(f.get('id') == rid for f in server.sent)


def test_codex_host_plan_stop_settles_once_and_never_sends_host_id(codex_plan_run):
    obj, sink, server, worker, results = codex_plan_run()
    server.complete(plan='proposal')
    rid = host_plan(sink)[0]
    obj.interrupt()
    obj.interrupt()
    worker.join(3)
    assert len(results) == 1 and results[0].interrupted and results[0].failure_reason == 'cancelled'
    assert server.next_turn == 1 and [v[3] for v in sink.interactions] == ['pending', 'resolved']
    assert not any(f.get('id') == rid or f.get('method') == 'turn/interrupt' for f in server.sent)
    with pytest.raises(EngineError, match='no longer pending'):
        obj.reply(rid, {'kind': 'plan_review', 'behavior': 'allow'})


def test_codex_stop_interrupts_only_active_owned_descendant_turns(codex_plan_run):
    obj, sink, server, worker, results = codex_plan_run()
    server.note('thread/started', thread={'id': 'child', 'parentThreadId': 'thread-1'})
    server.note('item/completed', thread='child', item={
        'type': 'collabAgentToolCall', 'tool': 'spawnAgent', 'receiverThreadIds': ['grandchild']})
    server.note('item/completed', item={'type': 'subAgentActivity', 'kind': 'started', 'agentThreadId': 'background'})
    server.note('thread/started', thread={'id': 'idle', 'parentThreadId': 'thread-1'})
    server.note('thread/started', thread={'id': 'foreign', 'parentThreadId': 'someone-else'})
    for thread, tid in [('child', 'child-old'), ('grandchild', 'grand-turn'),
                        ('background', 'background-turn'), ('idle', 'idle-turn'), ('foreign', 'foreign-turn')]:
        server.note('turn/started', thread=thread, turn={'id': tid})
    server.note('turn/completed', thread='child', turn={'id': 'child-old', 'status': 'completed'})
    server.note('turn/started', thread='child', turn={'id': 'child-new'})
    # 旧终态晚于新轮开始，不能把新轮的活动记录清掉。
    server.note('turn/completed', thread='child', turn={'id': 'child-old', 'status': 'completed'})
    server.note('turn/completed', thread='idle', turn={'id': 'idle-turn', 'status': 'completed'})
    server.drain()
    original_send = server.send
    def send(raw):
        original_send(raw)
        frame = json.loads(raw)
        if frame.get('method') == 'turn/interrupt':
            p = frame['params']
            server.note('turn/completed', thread=p['threadId'], turn={'id': p['turnId'], 'status': 'interrupted'})
    server.send = send
    obj.interrupt()
    worker.join(3)
    actual = {(f['params']['threadId'], f['params']['turnId']) for f in server.sent
              if f.get('method') == 'turn/interrupt'}
    assert actual == {('thread-1', 'turn-1'), ('child', 'child-new'),
                      ('grandchild', 'grand-turn'), ('background', 'background-turn')}
    assert len(results) == 1 and results[0].interrupted
    assert not worker.is_alive() and server.next_turn == 1
    assert not obj._descendant_turns
    # 后续新运行仍能正常开始/结束，不复用停止状态。
    again, _, next_server, next_worker, next_results = codex_plan_run(resume=True)
    next_server.complete(text='continued')
    next_worker.join(3)
    assert len(next_results) == 1 and next_results[0].output == 'continued'


def test_codex_stop_collects_late_descendant_turn_without_blocking_reader(codex_plan_run):
    obj, sink, server, worker, results = codex_plan_run()
    server.note('thread/started', thread={'id': 'child', 'parentThreadId': 'thread-1'})
    server.note('turn/started', thread='child', turn={'id': 'child-turn'})
    server.drain()
    original_send = server.send
    def send(raw):
        frame = json.loads(raw)
        if frame.get('method') == 'turn/interrupt':
            p = frame['params']
            if p['threadId'] == 'thread-1':
                server.note('thread/started', thread={'id': 'late-child', 'parentThreadId': 'child'})
                server.note('turn/started', thread='late-child', turn={'id': 'late-turn'})
            # 终态比RPC确认先到达，父完成不能先关掉连接。
            server.note('turn/completed', thread=p['threadId'], turn={'id': p['turnId'], 'status': 'interrupted'})
        original_send(raw)
    server.send = send
    stopper = threading.Thread(target=obj.interrupt, daemon=True)
    stopper.start()
    stopper.join(3)
    worker.join(3)
    assert not stopper.is_alive(), 'interrupt deadlocked on its own reader'
    assert not worker.is_alive() and len(results) == 1
    actual = {(f['params']['threadId'], f['params']['turnId']) for f in server.sent
              if f.get('method') == 'turn/interrupt'}
    assert actual == {('thread-1', 'turn-1'), ('child', 'child-turn'), ('late-child', 'late-turn')}
    assert not obj._descendant_turns


def test_codex_stop_sends_every_interrupt_before_waiting_for_any_reply(codex_plan_run):
    obj, sink, server, worker, results = codex_plan_run()
    for child, parent, tid in [('child', 'thread-1', 'child-turn'), ('grandchild', 'child', 'grand-turn')]:
        server.note('thread/started', thread={'id': child, 'parentThreadId': parent})
        server.note('turn/started', thread=child, turn={'id': tid})
    server.drain()
    original_send = server.send
    def send(raw):
        if json.loads(raw).get('method') == 'turn/interrupt':
            # 所有中断RPC都不确认；仍须先发全，再等终态。
            server.sent.append(json.loads(raw))
        else:
            original_send(raw)
    server.send = send
    stopper = threading.Thread(target=obj.interrupt, daemon=True)
    stopper.start()
    reached = threading.Event()
    # 用生产reader排空队列作调度屏障，不靠长sleep等串行RPC超时。
    for _ in range(100):
        calls = [f for f in server.sent if f.get('method') == 'turn/interrupt']
        if len(calls) == 3:
            reached.set()
            break
        threading.Event().wait(0.01)
    assert reached.is_set(), '一个无响应RPC挡住了其余父/子/孙中断'
    assert {(f['params']['threadId'], f['params']['turnId']) for f in calls} == {
        ('thread-1', 'turn-1'), ('child', 'child-turn'), ('grandchild', 'grand-turn')}
    assert stopper.is_alive() and worker.is_alive(), '真实终态前不应关连接'
    for f in calls:
        server.note('turn/completed', thread=f['params']['threadId'],
                    turn={'id': f['params']['turnId'], 'status': 'interrupted'})
    stopper.join(3)
    worker.join(3)
    assert not stopper.is_alive() and not worker.is_alive() and len(results) == 1


def test_codex_stop_does_not_wait_for_a_descendant_error_terminal(codex_plan_run):
    obj, sink, server, worker, results = codex_plan_run()
    server.note('thread/started', thread={'id': 'child', 'parentThreadId': 'thread-1'})
    server.note('turn/started', thread='child', turn={'id': 'child-turn'})
    server.drain()
    original_send = server.send
    def send(raw):
        frame = json.loads(raw)
        if frame.get('method') == 'turn/interrupt':
            # 子代理以 error 收尾、不再补 turn/completed；停主任务不该等满预算。
            if frame['params']['threadId'] == 'child':
                server.note('error', thread='child', turnId='child-turn',
                            error={'message': 'child gave up'})
            else:
                server.note('turn/completed', thread=frame['params']['threadId'],
                            turn={'id': frame['params']['turnId'], 'status': 'interrupted'})
        original_send(raw)
    server.send = send
    stopper = threading.Thread(target=obj.interrupt, daemon=True)
    stopper.start()
    stopper.join(3)
    worker.join(3)
    assert not stopper.is_alive(), 'error 收尾的子代理让停止等满了 10s 预算'
    assert not worker.is_alive() and len(results) == 1 and results[0].interrupted


def test_codex_host_plan_ignores_checklists_partial_child_and_foreign(codex_plan_run):
    obj, sink, server, worker, results = codex_plan_run()
    server.note('turn/plan/updated', turnId='turn-1', plan=[{'step': 'do work', 'status': 'pending'}])
    server.note('item/started', turnId='turn-1', item={'type': 'plan', 'text': 'partial'})
    server.note('item/plan/delta', turnId='turn-1', delta='partial')
    server.note('item/completed', turnId='turn-1', item={'type': 'plan', 'plan': [{'step': 'checklist'}]})
    server.note('item/completed', turnId='turn-1', item={'type': 'collabAgentSpawn', 'agentThreadId': 'child'})
    server.complete(plan='child proposal', thread='child')
    server.complete(plan='foreign proposal', thread='foreign')
    assert worker.is_alive() and not obj._waiting() and not sink.interactions
    assert not any(event.get('params', {}).get('threadId') == 'foreign' for _, event in sink.raw)
    assert any(event.get('params', {}).get('threadId') == 'child' for _, event in sink.raw)
    server.complete(text='no proposal')
    worker.join(3)
    assert len(results) == 1 and not sink.interactions


def test_codex_host_plan_eager_completion_and_invalid_decision(codex_plan_run):
    frames = [
        {'method': 'item/completed', 'params': {'threadId': 'thread-1', 'turnId': 'turn-1',
          'item': {'type': 'plan', 'text': 'eager proposal'}}},
        {'method': 'turn/completed', 'params': {'threadId': 'thread-1', 'turn': {'id': 'turn-1', 'status': 'completed'}}},
    ]
    obj, sink, server, worker, results = codex_plan_run(eager_frames=frames)
    rid = host_plan(sink)[0]
    with pytest.raises(EngineError, match='invalid plan review'):
        obj.reply(rid, {'kind': 'permission', 'behavior': 'allow'})
    assert obj._waiting() and worker.is_alive() and not results
    obj.reply(rid, {'kind': 'plan_review', 'behavior': 'deny'})
    worker.join(3)
    assert len(results) == 1 and server.next_turn == 1


def test_native_collectors_are_owned_by_turn_id_and_reset_between_queued_users():
    cp = CP()
    sink = RawEventSink(cp, payload())
    sink._stop.set()
    sink._wake.set()
    sink._thread.join(1)
    collectors = []
    class Collector:
        def __init__(self):
            self.observed = []
            self.completed = []
        def observe(self, event):
            self.observed.append(event)
        def complete(self, turn_id, before, after):
            self.completed.append((turn_id, before, after))
            return {"type": "team_turn_change_set", "turnId": turn_id, "extraIncomplete": True}
    def make():
        collector = Collector()
        collectors.append(collector)
        return collector
    sink.make_turn_changes = make
    try:
        sink.prepare_native_turn()
        sink.start_native_turn("first")
        sink.prepare_native_turn()
        sink.start_native_turn("second")
        sink.raw_event({"type": "assistant", "uuid": "first-output"})
        sink.complete_native_turn("first")
        sink.raw_event({"type": "assistant", "uuid": "second-output"})
        sink.complete_native_turn("second")
        sink.flush()
        assert collectors[0].observed == [{"type": "assistant", "uuid": "first-output"}]
        assert collectors[1].observed == [{"type": "assistant", "uuid": "second-output"}]
        assert collectors[0].completed[0][0] == "first"
        assert collectors[1].completed[0][0] == "second"
        events = [item["event"] for _, body in cp.calls for item in body.get("raw_events", [])]
        assert [e for e in events if e.get("type") == "team_turn_change_set"] == [
            {"type": "team_turn_change_set", "turnId": "first", "extraIncomplete": True},
            {"type": "team_turn_change_set", "turnId": "second", "extraIncomplete": True}]
    finally:
        sink.close()


def test_claude_queued_result_completes_each_real_sent_user_in_order():
    obj, sink, sent = turn()
    completed = []
    sink.complete_native_turn = completed.append
    obj._call = lambda *a, **kw: None
    obj._send_user("first")
    obj._send_user("queued")
    users = [event["uuid"] for direction, event in sink.raw if direction == "outbound"]
    obj._handle_sdk({"type": "result", "subtype": "success", "result": "first"})
    obj._handle_sdk({"type": "result", "subtype": "success", "result": "queued"})
    assert completed == users and not obj._native_user_ids


@pytest.mark.skipif(__import__("os").name != "posix", reason="real operator Git snapshots require POSIX")
def test_native_runner_turn_changes_uses_real_native_snapshot_registration(tmp_path):
    import os
    import pwd
    import subprocess
    from awb_node.git import savepoints
    from awb_node.team.turn_changes import TurnChanges
    account = pwd.getpwuid(os.getuid())
    personal = tmp_path / "operator"
    cwd = personal / "workspaces" / "scratch"
    cwd.mkdir(parents=True)
    op = SimpleNamespace(personal_root=str(personal), unix_uid=os.getuid(), unix_gid=os.getgid(),
                         unix_user=account.pw_name, home_dir=account.pw_dir, name=account.pw_name)
    subprocess.run(["git", "init", "-q", str(cwd)], check=True, capture_output=True)
    path = cwd / "file.txt"
    path.write_text("before\n", encoding="utf-8")
    cp = CP()
    sink = RawEventSink(cp, payload())
    sink._stop.set()
    sink._wake.set()
    sink._thread.join(1)
    sink.make_turn_changes = lambda: TurnChanges(op, str(cwd))
    sink.capture_files = lambda kind, anchor: TeamRunner.capture_chat_files(op, str(cwd), payload(), kind, anchor)
    def register(snapshot, anchor):
        result = savepoints.register_snapshot(cwd, op, session_id=snapshot["session_id"],
            source_commit=snapshot["commit"], kind="turn-start", anchor=anchor)
        return {**snapshot, "commit": result["commit"], "anchor_id": anchor}
    sink.register_files = register
    try:
        sink.prepare_native_turn()
        sink.raw_event({"type": "user", "uuid": "real-user"}, direction="outbound")
        sink.start_native_turn("real-user")
        sink.raw_event({"type": "x-kwork-file-preimage", "data": {"path": str(path),
                        "exists": True, "text": "before\n"}})
        path.write_text("after\n", encoding="utf-8")
        sink.complete_native_turn("real-user")
        sink.flush()
        events = [item["event"] for _, body in cp.calls for item in body.get("raw_events", [])]
        changes = next(event for event in events if event.get("type") == "team_turn_change_set")
        assert changes["isComplete"] is True and changes["incompleteReasons"] == []
        assert "-before" in changes["diff"] and "+after" in changes["diff"]
        boundaries = [event for event in events if event.get("type") in {
            "team_native_turn_started", "team_native_turn_completed"}]
        assert [event["file_snapshot"]["anchor_id"] for event in boundaries] == [
            "native-turn:real-user:before", "native-turn:real-user:after"]
    finally:
        sink.close()


@pytest.mark.parametrize(("engine", "method"), [
    ("claude", ""), ("codex", "item/agentMessage/delta"),
    ("codex", "item/commandExecution/outputDelta"),
])
def test_native_chat_output_redacts_a_run_token_split_across_deltas(engine, method):
    cp = CP()
    token = payload()["run_token"]
    sink = RawEventSink(cp, {**payload(), "engine": engine})
    try:
        for part in (token[:4], token[4:8], token[8:] + " visible"):
            if engine == "claude":
                event = {"type": "stream_event", "event": {"type": "content_block_delta", "index": 0,
                         "delta": {"type": "text_delta", "text": part}}}
            else:
                event = {"method": method, "params": {"itemId": "i1", "delta": part}}
            sink.raw_event(event)
    finally:
        sink.close()
    events = [row["event"] for path, body in cp.calls if path.endswith("/raw-events")
              for row in body["raw_events"]]
    assert len(events) == 3
    joined = "".join(event["event"]["delta"]["text"] if engine == "claude"
                     else event["params"]["delta"] for event in events)
    assert joined == "[REDACTED TEAM TOKEN] visible"
    assert token[:8] not in repr(events)
