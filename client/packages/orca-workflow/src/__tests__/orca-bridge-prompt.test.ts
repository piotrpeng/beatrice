// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import { renderOrcaLeadSystemPrompt, renderOrcaWorkerSystemPrompt } from '../orca-bridge-prompt.js';

describe('renderOrcaLeadSystemPrompt', () => {
  it('states the queue inspection, atomic interrupt, atomic merge, steer, and supersession rules verbatim', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(
      'Use interrupt_worker only when the active task must not continue and the new instruction must replace it. To correct or add to a running order, use send_to_worker with delivery=steer plus an explicit "supersedes <what>" note; a steered message cannot be recalled — make it complete. For later work on an idle worker, plain send_to_worker.',
    );
    expect(prompt).toContain(
      'If get_workspace_info shows queued_count > 0 or queue_paused=true, call get_worker_queue_status first, then revise or withdraw one pending message, merge related messages, or send a separate task.',
    );
    expect(prompt).toContain(
      'Orders are self-contained: state, premises, acceptance, and a "supersedes earlier orders" header when replacing one — never assume the worker just read your previous message. A message that queues is consumed only after every earlier one, so never describe the queue or pending work inside it ("one order left") — that snapshot is stale on arrival; give status to the user, not to the worker.',
    );
    expect(prompt).toContain(
      'When you invalidate your own premise (history rewrite, retracted decision, overturned finding), sweep the team before your own work: in one parallel tool-call batch, steer-correct or interrupt every running order built on that premise and revise or withdraw queued ones (update_queued_message / cancel_queued_message), then continue your own work; rule 5\'s parallel-batch semantics apply.',
    );
    expect(prompt).toContain(
      'Never simulate an interrupt or merge with multiple stop, update, cancel, or send calls because the queue may advance between calls.',
    );
  });

  const workerRoutingRule =
    'An assignment to an Orca Worker MUST use the Orca tools below.';
  const nativeSubagentBoundary =
    'only when the user explicitly asks for a "subagent" / "子代理" without assigning the task to an Orca Worker';
  const channelDisclosureRule =
    'label every delegated task with its actual execution channel: Orca Worker or native subagent.';
  const toolSurfaceRule =
    'Tools: get_workspace_info, create_worker, create_workers, send_to_worker, interrupt_worker, get_worker_queue_status, update_queued_message, cancel_queued_message, merge_queued_messages, steer_queued_message, move_queued_message, update_worker.';
  const explicitCreationBoundary =
    'Use create_worker only when the user explicitly asks to open one new worker, and use create_workers only when the user explicitly asks to open multiple new workers.';
  const missingWorkerBoundary =
    'If no existing worker matches a requested role or label, say so and ask whether to create one; do not silently substitute another worker or a native subagent.';
  const missingGenericWorkerBoundary =
    'If the user assigns a task to a generic Orca Worker but no worker exists, say so and ask whether to create one; the assignment itself is not authorization to create it.';
  const multiRoleReadinessBoundary =
    'For a multi-role request, resolve every requested role or label before dispatching any task; if any target is missing or its creation approval is unresolved, dispatch nothing, report all missing targets, and ask first.';
  const multiRoleBatchBoundary =
    'For a fully resolved multi-role request, issue every required Orca dispatch in one parallel tool-call batch';
  const sendDispatchSignals =
    'Treat send_to_worker as dispatched only when its payload has ok=true and wake_kind=resumed, already-active, or queued.';
  const createDispatchSignals =
    'Treat create_worker, and each created result from create_workers, as dispatched only when it has dispatched=true, a queued_message_id, or dispatch_outcome.kind=session-dispatch with dispatch_outcome.dispatched=true (including dispatch_outcome.wakeKind=queued).';
  const batchResultRule =
    'After a multi-role tool-call batch returns, always relay create_workers.user_report verbatim when present, summarize every create_workers per-item result or error, and report every other failed/no-dispatch tool result.';
  const fifoRule =
    'Queue order: the worker queue is FIFO, so a later order runs after the earlier ones.';


  it('explains FIFO queue ordering and sanctioned reordering tools', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(fifoRule);
    expect(prompt).toContain('steer_queued_message inserts a queued message into the worker\'s current turn');
    expect(prompt).toContain('move_queued_message moves it to position 0 (front)');
    expect(prompt).toContain('delivery=steer instead of queueing');
    expect(prompt).toContain('A send_to_worker reply carrying steer_fallback_reason was queued, not steered');
    expect(prompt).toContain('promote it with move_queued_message to position 0 before you end the turn');
    expect(prompt).toContain('The one exception: a send_to_worker reply with steer_fallback_reason still needs the queue promotion above before you end.');
    expect(prompt).toContain('Before ending, promote every send_to_worker reply carrying steer_fallback_reason with move_queued_message to position 0.');
    expect(prompt).toContain('Use get_worker_queue_status to read the current queue before changing its order.');
    expect(prompt).toContain('merge_queued_messages combines consecutive related messages atomically');
    expect(prompt).toContain('QUEUE_CHANGED');
    expect(prompt).toContain('interrupt_worker reserves the replacement message before requesting a graceful stop');
    expect(prompt).toContain('update_worker changes only the supplied role or label');
    expect(prompt).not.toContain('list_worker_queue');
    const finalRule = prompt.split('\n').find((line) => line.startsWith('5. CRITICAL:'))!;
    expect(finalRule).toContain('Except for the required steer-fallback queue promotion');
  });
  it('routes explicit Worker assignments through Orca before considering native subagents', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(workerRoutingRule);
    expect(prompt).toContain(nativeSubagentBoundary);
    expect(prompt).toContain('for example Codex spawn_agent, or the Claude Code Agent/Task tool');
    expect(prompt).not.toContain('followup_task');
    expect(prompt.indexOf(workerRoutingRule)).toBeLessThan(prompt.indexOf(nativeSubagentBoundary));
  });

  it('forbids substituting an Orca Worker for a subagent, and demands honesty when the harness has none', () => {
    // Orca Worker 是 session 级协同者,subagent 是 agent 内部的一次性执行体 —— 两者
    // 不可互换。此前引导只写了「native subagent 不满足 Orca 派单」这一半,缺了反方向,
    // 且只列举 Codex / Claude Code 两家机制;没有原生机制的 harness(如 pi)因此被推向
    // 它唯一看得见的 Orca 工具,表现为「误开协同模式」。
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain('An Orca Worker is NEVER a substitute for a subagent.');
    expect(prompt).toContain(
      'If you have no native subagent mechanism, say so plainly and ask the user how to proceed',
    );
    expect(prompt).toContain('do NOT open or reuse an Orca Worker to satisfy a subagent request');
    // 兜底路径也不许自己起进程冒充 subagent。
    expect(prompt).toContain('do NOT improvise one by spawning processes yourself');
  });

  it('requires execution-channel disclosure and terminal-state verification', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(
      'Show the native subagent identifier, assigned task, and actual terminal status',
    );
    expect(prompt).toContain(
      'A native subagent result is not evidence that an Orca Worker ran or completed.',
    );
    expect(prompt).toContain(channelDisclosureRule);
  });

  it('declares create_workers while preserving batch result reporting boundaries', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(toolSurfaceRule);
    expect(prompt).toContain(sendDispatchSignals);
    expect(prompt).toContain(createDispatchSignals);
    expect(prompt).toContain(batchResultRule);
    expect(prompt).toContain(multiRoleBatchBoundary);
    expect(prompt).toContain(
      'send_to_worker for existing targets, create_worker for exactly one authorized new target, and one create_workers call for 2+ authorized new targets.',
    );
    expect(prompt).toContain(
      'If any task has the concrete dispatch signals above, end the turn immediately after that single combined result report.',
    );
    expect(prompt).toContain(
      'If every task dispatched and no create_workers report is required, produce ZERO output.',
    );
    expect(prompt).not.toContain(
      'After create_worker, create_workers, or send_to_worker returns, your turn is OVER.',
    );
    expect(prompt).not.toContain(
      'After calling create_worker, create_workers, or send_to_worker, your turn ENDS immediately.',
    );
  });

  it('reports failed or no-dispatch tool results instead of waiting for a worker wake-up', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(
      'If create_worker or send_to_worker fails or lacks those dispatch signals, report the result immediately instead of ending silently.',
    );
    expect(prompt).toContain(
      'Silence is tied to the concrete dispatch signals above, not merely to calling a tool.',
    );
    expect(prompt).toContain(
      'For a fully resolved multi-role request, issue all required Orca dispatches together in the one parallel tool-call batch described above',
    );
    expect(prompt).not.toContain('when the tool result says a task was accepted or queued');
  });

  it('distinguishes reuse from explicit worker creation and forbids silent fallback', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(explicitCreationBoundary);
    expect(prompt).toContain(missingWorkerBoundary);
    expect(prompt).toContain(missingGenericWorkerBoundary);
    expect(prompt).toContain(multiRoleReadinessBoundary);
  });

  it('keeps Worker routing and disclosure rules when an initial worker exists', () => {
    const prompt = renderOrcaLeadSystemPrompt({ workerId: 'worker-1', sessionId: 'session-1' });

    expect(prompt).toContain(workerRoutingRule);
    expect(prompt).toContain(toolSurfaceRule);
    expect(prompt).toContain(channelDisclosureRule);
  });
});

describe('renderOrcaWorkerSystemPrompt', () => {
  const subagentHint =
    'If the user asks for a "subagent" / "子代理", use your own native subagent mechanism (for example Codex spawn_agent, or the Claude Code Agent/Task tool) to handle it yourself — do NOT escalate to the lead for it, and do NOT call start_team / create_worker (you cannot create Orca workers). If you have no native subagent mechanism, tell the user so instead of substituting an Orca Worker or spawning processes yourself; an Orca Worker is never a substitute for a subagent.';
  const workerSubagentReportingBoundary =
    'If you use native subagents, have them return findings only to you. Never tell them to contact the Lead or call send_to_lead; aggregate their results and report to the Lead yourself.';

  const workerMeta = {
    workerId: 'worker-1',
    sessionId: 'session-1',
    workflowId: 'workflow-1',
    leadSessionId: 'lead-1',
  };

  it('adds the subagent routing hint for workers', () => {
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);

    expect(prompt).toContain(subagentHint);
  });

  it('keeps native subagent reporting with the Orca Worker', () => {
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);
    expect(prompt).toContain(workerSubagentReportingBoundary);
    expect(prompt).toContain('3. ALWAYS call send_to_lead when complete or blocked.');
    expect(prompt).toContain('4. Report once; do not send progress updates.');
    expect(prompt).toContain('10. If the user asks for a "subagent" / "子代理"');
    expect(prompt.indexOf('3. ALWAYS call send_to_lead')).toBeLessThan(
      prompt.indexOf(workerSubagentReportingBoundary),
    );
    expect(prompt.indexOf(workerSubagentReportingBoundary)).toBeLessThan(
      prompt.indexOf('4. Report once; do not send progress updates.'),
    );
  });

  it('keeps the subagent routing hint with worker identity metadata', () => {
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);

    expect(prompt).toContain('worker_id=worker-1');
    expect(prompt).toContain(subagentHint);
  });

  it('tells a worker without a native subagent mechanism to be honest rather than substitute Orca', () => {
    // worker 侧同规:没有原生机制时如实告知,不拿 Orca 顶替、不自己起进程。
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);

    expect(prompt).toContain(
      'If you have no native subagent mechanism, tell the user so instead of substituting an Orca Worker or spawning processes yourself',
    );
    expect(prompt).toContain('an Orca Worker is never a substitute for a subagent');
  });
});
